// 探测当前部署支持哪种联机 transport
// Vercel 部署：配置了 KV_REST_API_URL → http
// 没配置 KV，也没配置 ROOM_WS_URL → none（联机不可用）

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const hasKv = !!(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
  const wsUrl = process.env.ROOM_WS_URL || "";
  if (wsUrl) {
    res.end(JSON.stringify({ transport: "ws", url: wsUrl }));
    return;
  }
  if (hasKv) {
    res.end(JSON.stringify({ transport: "http" }));
    return;
  }
  res.end(JSON.stringify({ transport: "none" }));
};
