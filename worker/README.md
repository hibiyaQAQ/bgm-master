# bangumi-master 联机 Worker

供 Netlify 部署的站点使用：单独把这个 Cloudflare Worker 部署到 Cloudflare，提供 `wss://your-worker.workers.dev/ws` 的房间 WebSocket 服务。Vercel 部署不需要这个 Worker（Vercel 端走 `/api/room/*` + Vercel KV）。

## 部署步骤

```bash
cd worker
npm install
# 题库 URL 必须指向已部署的 Netlify 站点的 /data/galgame_list.json
# 也可以填 https://cdn.jsdelivr.net/gh/<your-github>/bangumi-master@master/data/galgame_list.json
wrangler secret put SEED_URL
wrangler deploy
```

部署完成后，把 `wss://your-worker.workers.dev/ws`（注意是 wss + /ws）写入 Netlify 站点环境变量 `ROOM_WS_URL`。

## 本地调试

```bash
wrangler dev
# 默认监听 ws://127.0.0.1:8787/ws
```

要让前端临时连本地 Worker，可以在浏览器控制台执行：

```js
window.__BGM_MP_WS__ = 'ws://127.0.0.1:8787/ws'
```

再点击页面右上角的「🎮」按钮，前端就会优先用这个 URL 连接。

## 协议

与 Vercel HTTP 后端共用同一套消息 schema：
- 客户端 → 服务端：`{type: 'createRoom' | 'joinRoom' | 'startGame' | 'answer' | 'advance' | 'returnToLobby' | 'updateNickname' | 'updateSettings' | 'leaveRoom', ...}`
- 服务端 → 客户端：`{type: 'connected' | 'joined' | 'roomState' | 'gameState' | 'error', ...}`
