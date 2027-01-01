# dsh-voice-router

给语音助手用的本机路由：把一句话送进一个**已经存在的 DSH 会话**，等这一轮跑完，再把最终助手回复带回给语音端播报。

- 只监听 `127.0.0.1:18789`（可用环境变量改端口），不暴露公网
- 每个请求都要带 `Authorization: Bearer <密钥>`；没配密钥时一律 401
- 许可证：MIT

## 安装

```bash
dsh plugin --profile desktop add github:2q366/dsh-voice-router
```

或在桌面版「插件页 → 添加插件」填本目录绝对路径。装好后重启 DSH。

## 配置密钥（必须）

任选其一：
1. 环境变量：`VOICE_ROUTER_KEY` 或 `AGENT_KEY`（启动 DSH 前设置）。
2. env 文件：在 `$DSH_HOME/voice-router.env`（默认 `%USERPROFILE%\.dsh\voice-router.env`）写一行 `AGENT_KEY=<你的随机长密钥>`。路径可用 `DSH_VOICE_ROUTER_ENV_FILE` 覆盖；env 文件优先于环境变量。

默认端口 18789（`DSH_VOICE_ROUTER_PORT`）；日志默认 `$DSH_HOME/data/voice-router/voice-router.log`（`DSH_VOICE_ROUTER_LOG`）。

## 使用

启动 DSH 后插件自动加载。先准备一个会话（用已有 sessionId，或 `POST /admin/create-session` 创建），再调用：

```bash
curl -s -X POST http://127.0.0.1:18789/prompt \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"sessionId":"session-…","content":"你好"}'
```

- `POST /prompt`：送文本进会话并等最终回复；`sessionId` 与 `content`（或 `text`）必填；`mode` 为 `queue`（默认）或 `steer`；`timeoutMs` 夹在 1–850 秒，默认 850 秒。
- `POST /admin/create-session`：`title`（默认「语音助手」）、`cwd`（默认用户主目录）、`agentPreset`（默认 `standard`）都可选；返回 `sessionId`，不写别名表。
- `GET /health`：检查网关是否可用（`gateway: true/false`）。
- 返回 JSON：`ok`、`reason`（如 `idle` / `timeout` / `input-required`）、`text`（最终助手回复）、`truncated`、`attempts`。

## 边界

- 依赖 DSH 提供 `typertGateway`（`session.state` / `prompt` / `wait` 等）；没有则 503。实测 DSH 0.4.x，声明兼容 `>=0.4.0-rc.1 <0.5.0-0`。
- 只取最终文字回复，不取工具调用中间输出；不做 ASR/TTS，也不维护会话别名表。
- 手机等远程设备接入需自己另搭桥接；请求体上限 64 KB；日志不记对话内容。

## 许可证

MIT © 2026 2q366
