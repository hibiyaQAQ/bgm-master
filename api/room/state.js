const lib = require("./_lib");

const MAX_WAIT_MS = 8000;
const POLL_INTERVAL_MS = 700;

function parseQuery(req) {
  const url = new URL(req.url, "http://x");
  return Object.fromEntries(url.searchParams.entries());
}

// 限时模式到点 / 经典模式有人退到剩 0 人时，懒清理一次
function maybeFinalizeTimed(room) {
  if (room.status !== "question" && room.status !== "reveal") return false;
  if (room.mode !== "timed") return false;
  if (!room.endsAt) return false;
  if (Date.now() < room.endsAt) return false;
  room.status = "ended";
  room.reveal = { reason: "时间到" };
  lib.bump(room);
  return true;
}

module.exports = async (req, res) => {
  if (req.method !== "GET") return lib.emptyError(res, 405, "method not allowed");
  if (!lib.isKvReady()) return lib.emptyError(res, 503, "KV not configured");

  const query = parseQuery(req);
  const code = String(query.code || "").trim().toUpperCase();
  const token = String(query.token || "");
  const sinceRaw = Number.parseInt(query.v || "0", 10);
  const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
  if (!/^[A-Z0-9]{4,8}$/.test(code)) return lib.emptyError(res, 400, "bad code");

  const start = Date.now();
  while (true) {
    const room = await lib.kvGetRoom(code);
    if (!room) return lib.emptyError(res, 404, "room not found");
    const player = token ? lib.findPlayer(room, token) : null;
    if (token && !player) {
      // 玩家被踢 / 已退出
      return lib.jsonResponse(res, 200, { ok: true, gone: true });
    }

    const changedByTimeout = maybeFinalizeTimed(room);
    if (changedByTimeout) {
      try {
        await lib.kvSetRoom(room);
      } catch (err) {
        // 写入失败也返回最新状态
      }
    }

    if (player) {
      player.lastSeen = Date.now();
    }

    if (room.version > since || changedByTimeout) {
      return lib.jsonResponse(res, 200, {
        ok: true,
        room: lib.publicRoom(room, token || ""),
        game: lib.publicGameState(room, token || ""),
      });
    }

    if (Date.now() - start >= MAX_WAIT_MS) {
      return lib.jsonResponse(res, 200, { ok: true, stale: true, version: room.version });
    }
    await lib.sleep(POLL_INTERVAL_MS);
  }
};
