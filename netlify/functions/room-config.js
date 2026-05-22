// Netlify 部署默认走外置 Cloudflare Worker WebSocket
// 在 Netlify 站点环境变量配置 ROOM_WS_URL=wss://your-worker.workers.dev/ws

exports.handler = async () => {
  const wsUrl = process.env.ROOM_WS_URL || "";
  if (wsUrl) {
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
      body: JSON.stringify({ transport: "ws", url: wsUrl }),
    };
  }
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({ transport: "none" }),
  };
};
