# dsh-voice-router

给语音助手用的本机路由：把一句话送进一个**已经存在的 DSH 会话**，等这一轮跑完，再把最终助手回复带回给语音端播报。

A loopback-only HTTP bridge for voice assistants: send a transcript into an existing [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) session, wait for the turn to finish, and get the final assistant reply back for speech output.

- 当前版本：**1.1.0**
- 只监听 `127.0.0.1:18789`（可用环境变量改端口），**不暴露公网**
- 每个请求都要带 `Authorization: Bearer <密钥>`；没有密钥或密钥不对一律 401
- 许可证：MIT

## 它做什么

语音助手（ASR → 你的脚本 → TTS）拿到用户说的话之后，通常需要一个「把话交给 agent、等它干完、拿回结果」的接口。本插件在 DSH 宿主进程里开一个仅本机可达的 HTTP 端点：

1. `POST /prompt` 把文本送进指定会话（`queue` 排队或 `steer` 插队）；
2. 通过宿主的 `typertGateway` 调 `session.state` / `session.prompt` / `session.wait`，等这一轮真正结束；
3. 返回最终助手文字回复（优先取最后一条纯文本助手消息，跳过工具调用中间输出）。

不注入 DSH 的 `apiProxy`，不改宿主行为；卸载插件即关闭端点。

## 安装

### 方式一：从 GitHub 安装（推荐）

```bash
dsh plugin --profile desktop add github:2q366/dsh-voice-router
```

首次安装若提示构建批准（`allowBuilds`），按提示把对应 key 写入 profile 的 `pnpm-workspace.yaml` 后重试。

### 方式二：本地目录安装

克隆或解压到一个固定位置，在桌面版「插件页 → 添加插件」填本目录绝对路径，或：

```bash
dsh plugin --profile desktop add /path/to/dsh-voice-router
```

修改后重启 DSH 桌面端让插件加载。

## 配置密钥（必须）

任选其一：

1. **环境变量**：设置 `VOICE_ROUTER_KEY`（或 `AGENT_KEY`）后启动 DSH。
2. **env 文件**：在 `$DSH_HOME/voice-router.env`（未设 `DSH_HOME` 时为 `%USERPROFILE%\.dsh\voice-router.env`）写一行：

   ```
   AGENT_KEY=你自己生成的一串随机密钥
   ```

   文件路径可用 `DSH_VOICE_ROUTER_ENV_FILE` 覆盖。env 文件优先于环境变量。

密钥建议用随机长字符串（例如 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`）。**没有配置密钥时所有请求都返回 401**，端点等于关闭。

### 环境变量一览

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_VOICE_ROUTER_PORT` | `18789` | 监听端口（仅 127.0.0.1） |
| `DSH_VOICE_ROUTER_ENV_FILE` | `$DSH_HOME/voice-router.env` | 读取 `AGENT_KEY` 的 env 文件路径 |
| `DSH_VOICE_ROUTER_LOG` | `$DSH_HOME/data/voice-router/voice-router.log` | 日志文件路径（目录自动创建） |
| `VOICE_ROUTER_KEY` / `AGENT_KEY` | — | 直接以环境变量提供密钥（env 文件缺失时回退） |
| `DSH_HOME` | `%USERPROFILE%\.dsh` | DSH 数据目录 |

## HTTP 接口

所有接口都要求 `Authorization: Bearer <密钥>`（定时安全比较）。请求体上限 64 KB。

### `POST /prompt` — 送一句话进会话并等回复

```json
{ "sessionId": "session-…", "content": "帮我看看今天的日程", "mode": "queue", "timeoutMs": 120000 }
```

- `sessionId`（必填）：目标会话编号，必须是已存在的会话。
- `content`（或 `text`，必填）：要发送的文本。
- `mode`（可选）：`queue`（默认，排队）或 `steer`（插队引导）。
- `timeoutMs`（可选）：等待上限，夹在 1 秒–850 秒，默认 850 秒。

成功返回：

```json
{ "ok": true, "accepted": true, "sessionId": "session-…", "reason": "idle", "text": "最终助手回复", "truncated": false, "attempts": 1 }
```

- `ok` 为 `true` 表示这一轮正常结束（`reason: "idle"`）；`text` 是最终助手文字回复。
- 轮次结束但没有文字回复时 `ok: false` 且附 `message` 说明（可能被阻塞或没有输出）。
- 会话不存在 → 404；宿主没有 `typertGateway` → 503；其它执行错误 → 502。
- 刚提交的 prompt 可能稍晚才进入收件箱：插件会用同一 `afterSeq` 重试 `session.wait`（最多 6 次），避免把「还没开始」误报成空回复。

### `POST /admin/create-session` — 新建会话

```json
{ "title": "语音助手", "cwd": "C:/work", "agentPreset": "standard" }
```

三个字段都可选：`title` 默认「语音助手」，`cwd` 默认用户主目录，`agentPreset` 默认 `standard`。返回 `{ ok, sessionId, title, renamed, … }`；创建成功但改名失败时附 `renameError`（不影响会话可用）。

### `GET /health` — 健康检查

返回 `{ ok: true, service: "dsh-voice-router", gateway: true/false, port, version }`（同样需要密钥）。

### 示例

```bash
KEY=你的密钥
# 新建会话
curl -s -X POST http://127.0.0.1:18789/admin/create-session \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"title":"语音助手"}'
# 送一句话并等回复
curl -s -X POST http://127.0.0.1:18789/prompt \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"sessionId":"session-…","content":"你好，介绍一下你自己"}'
```

## 实测环境与边界

- Windows 桌面版 DSH 0.4.x 实测（0.4.0-rc.1 / 0.4.0-rc.2，声明兼容范围 `>=0.4.0-rc.1 <0.5.0-0`）。依赖宿主提供 `typertGateway`（`session.state` / `session.prompt` / `session.wait`）；没有该服务的宿主会得到 503。
- 语音轮次可能长达数分钟：服务端已关闭 Node 默认的 5 分钟 `requestTimeout`，等待上限默认 850 秒。
- 只取最终文字回复：工具调用的中间输出不算最终回复；一轮被阻塞/中断时按 `reason` 如实返回。
- 日志只记录会话编号前缀、结果原因与回复字数，不记录对话内容。
- 本插件不做 ASR/TTS，也不维护会话别名表——那些属于你的语音端脚本；它只负责「文本进、回复出」这一段。

## 许可证

MIT © 2026 2q366

## 展示图（示意图）

以下为 AI 生成的示意图，并非实际运行画面。

![语音路由流程示意](assets/screenshots/01-voice-router-flow.png)

![语音波形转为消息并返回回复示意](assets/screenshots/02-voice-router-reply.png)