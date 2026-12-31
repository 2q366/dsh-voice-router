import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

export const name = 'voice-router'
export const inject = []

const HOST = '127.0.0.1'
const PORT = Number(process.env.DSH_VOICE_ROUTER_PORT || 18789)
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const ENV_FILE = process.env.DSH_VOICE_ROUTER_ENV_FILE || path.join(DSH_HOME, 'voice-router.env')
const LOG_FILE = process.env.DSH_VOICE_ROUTER_LOG || path.join(DSH_HOME, 'data', 'voice-router', 'voice-router.log')
const MAX_BODY = 64 * 1024
const MAX_WAIT_MS = 850000

let logDirReady = false
function log(line) {
  try {
    if (!logDirReady) {
      fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })
      logDirReady = true
    }
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`)
  } catch {}
}

function agentKey() {
  try {
    for (const raw of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const at = line.indexOf('=')
      if (at < 0) continue
      if (line.slice(0, at).trim() === 'AGENT_KEY') {
        return line.slice(at + 1).trim().replace(/^['"]|['"]$/g, '')
      }
    }
  } catch {}
  return process.env.VOICE_ROUTER_KEY || process.env.AGENT_KEY || ''
}

function authorized(req) {
  const key = agentKey()
  if (!key) return false
  const expected = Buffer.from(`Bearer ${key}`)
  const got = Buffer.from(String(req.headers.authorization || ''))
  return got.length === expected.length && crypto.timingSafeEqual(got, expected)
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          reject(Object.assign(new Error('JSON object required'), { status: 400 }))
        } else {
          resolve(value)
        }
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

function peerOf(ctx) {
  try {
    const connection = ctx.get && ctx.get('connection')
    const peer = connection && connection.browserPeer
    return peer && typeof peer === 'object' ? peer : null
  } catch {
    return null
  }
}

async function gatewayInvoke(ctx, namespace, method, args) {
  const gateway = ctx.get && ctx.get('typertGateway')
  if (!gateway || typeof gateway.invoke !== 'function') {
    throw Object.assign(new Error('这台电脑的 DSH 没有提供 typertGateway'), { code: 'host-unavailable' })
  }
  const request = { namespace, method, args }
  const peer = peerOf(ctx)
  if (peer) request.peer = peer
  return gateway.invoke(request)
}

function messageText(ev) {
  const content = ev && ev.data && ev.data.message && ev.data.message.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
    .trim()
}

function hasToolCall(ev) {
  const content = ev && ev.data && ev.data.message && ev.data.message.content
  return Array.isArray(content) && content.some(part => part && part.type === 'tool-call')
}

/** session/wait returns newest-first assistant messages. Prefer the final text-only assistant message. */
function finalReply(records) {
  let fallback = ''
  for (const record of Array.isArray(records) ? records : []) {
    const ev = record && record.type === 'event' ? record.event : record
    if (!ev || ev.type !== 'assistant/message') continue
    const text = messageText(ev)
    if (!text) continue
    if (!hasToolCall(ev)) return text
    if (!fallback) fallback = text
  }
  return fallback
}

function normalizeError(error) {
  const code = typeof (error && error.code) === 'string' ? error.code : 'voice-router-error'
  const message = typeof (error && error.message) === 'string' ? error.message : String(error)
  const details = error && error.details && typeof error.details === 'object' ? error.details : undefined
  return { code, message, ...(details ? { details } : {}) }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function handle(ctx, req, res) {
  if (!authorized(req)) {
    sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '缺少或无效的语音路由密钥' } })
    return
  }
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
  if (req.method === 'GET' && url.pathname === '/health') {
    const gateway = ctx.get && ctx.get('typertGateway')
    sendJson(res, 200, { ok: true, service: 'dsh-voice-router', gateway: Boolean(gateway), port: PORT, version: 2 })
    return
  }
  if (req.method === 'POST' && url.pathname === '/admin/create-session') {
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: { code: 'bad-request', message: error.message } })
      return
    }
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : '语音助手'
    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : os.homedir()
    const agentPreset = typeof body.agentPreset === 'string' && body.agentPreset.trim()
      ? body.agentPreset.trim() : 'standard'
    try {
      const created = await gatewayInvoke(ctx, 'session', 'create', { request: { cwd, agentPreset } })
      const sessionId = created && created.sessionId
      if (!sessionId) throw Object.assign(new Error('session.create 没有返回 sessionId'), { code: 'voice-router/create-failed' })
      let renamed = null
      let renameError = null
      try {
        renamed = await gatewayInvoke(ctx, 'session', 'rename', { request: { sessionId, title } })
      } catch (error) {
        renameError = normalizeError(error)
        log(`create-session rename failed ${sessionId.slice(0, 24)}: ${renameError.code}`)
      }
      log(`created session ${sessionId} title=${title} preset=${agentPreset}`)
      sendJson(res, 200, {
        ok: true,
        sessionId,
        agentPreset: (created && created.agentPreset) || agentPreset,
        title: (renamed && renamed.title) || title,
        renamed: Boolean(renamed),
        ...(renameError ? { renameError } : {}),
      })
    } catch (error) {
      const failure = normalizeError(error)
      log(`create-session error: ${failure.code}`)
      sendJson(res, 502, { ok: false, error: failure })
    }
    return
  }
  if (req.method !== 'POST' || url.pathname !== '/prompt') {
    sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '只提供 POST /prompt、POST /admin/create-session 与 GET /health' } })
    return
  }

  let body
  try {
    body = await readJson(req)
  } catch (error) {
    sendJson(res, error.status || 400, { ok: false, error: { code: 'bad-request', message: error.message } })
    return
  }
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
  const content = typeof body.content === 'string' ? body.content.trim()
    : typeof body.text === 'string' ? body.text.trim() : ''
  if (!sessionId || !content) {
    sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, content }' } })
    return
  }
  if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer') {
    sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: "mode 只能是 'queue' 或 'steer'" } })
    return
  }
  const mode = body.mode === 'steer' ? 'steer' : 'queue'
  const requestedWait = Number(body.timeoutMs)
  const timeoutMs = Number.isFinite(requestedWait)
    ? Math.max(1000, Math.min(MAX_WAIT_MS, Math.floor(requestedWait)))
    : MAX_WAIT_MS

  try {
    const before = await gatewayInvoke(ctx, 'session', 'state', { request: { sessionId } })
    const afterSeq = before && Number.isSafeInteger(before.cursor) ? before.cursor : -1
    const promptId = `voice-router-${crypto.randomUUID()}`
    await gatewayInvoke(ctx, 'session', 'prompt', {
      request: {
        sessionId,
        content: [{ type: 'text', text: content }],
        mode,
        requestId: promptId,
      },
    })
    const deadline = Date.now() + timeoutMs
    let waited = null
    let reason = 'timeout'
    let text = ''
    let attempts = 0
    // A freshly accepted prompt can land in the inbox a beat after session.wait
    // first samples an idle state. Retry the wait with the same afterSeq until
    // the turn is actually visible instead of reporting an empty reply.
    for (let attempt = 0; attempt < 6; attempt++) {
      attempts = attempt + 1
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      waited = await gatewayInvoke(ctx, 'session', 'wait', {
        request: {
          sessionId,
          afterSeq,
          maxMessages: 12,
          timeoutMs: Math.max(1000, remaining),
        },
      })
      reason = waited && typeof waited.reason === 'string' ? waited.reason : 'timeout'
      const records = waited && waited.output && Array.isArray(waited.output.records) ? waited.output.records : []
      text = finalReply(records)
      if (text || reason !== 'idle') break
      if (attempt < 5 && Date.now() < deadline) await sleep(1000)
    }
    log(`prompt ${sessionId.slice(0, 24)} accepted, reason=${reason}, text=${text.length} chars`)
    sendJson(res, 200, {
      ok: reason === 'idle',
      accepted: true,
      sessionId,
      reason,
      text,
      truncated: Boolean(waited && waited.output && waited.output.truncated),
      attempts,
      ...(reason === 'idle' && !text ? {
        message: '这一轮结束了，但没有取到最终文字回复（可能被阻塞或没有输出）',
      } : {}),
    })
  } catch (error) {
    log(`error ${sessionId.slice(0, 24)}: ${normalizeError(error).code}`)
    const failure = normalizeError(error)
    const status = failure.code === 'session/not-found' ? 404 : failure.code === 'host-unavailable' ? 503 : 502
    sendJson(res, status, { ok: false, error: failure })
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const server = http.createServer((req, res) => {
      handle(ctx, req, res).catch(error => {
        log(`unhandled: ${normalizeError(error).code}`)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: normalizeError(error) })
        } else {
          res.end()
        }
      })
    })
    // Voice turns can take minutes; Node's default 5-minute requestTimeout would cut them off.
    server.requestTimeout = 0
    server.headersTimeout = 60_000
    server.on('error', error => log(`server error: ${error.message}`))
    server.listen(PORT, HOST, () => log(`listening on ${HOST}:${PORT}`))
    log('plugin applied')
    return () => {
      log('plugin disposed')
      try {
        server.closeAllConnections?.()
        server.close()
      } catch {}
    }
  }, 'voice-router http server')
}
