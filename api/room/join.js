const lib = require("./_lib");

module.exports = async (req, res) => {
  if (req.method !== "POST") return lib.emptyError(res, 405, "method not allowed");
  if (!lib.isKvReady()) return lib.emptyError(res, 503, "KV not configured");

  let body;
  try {
    body = await lib.readJsonBody(req);
  } catch (err) {
    return lib.emptyError(res, 400, "invalid body");
  }

  const code = String(body.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) return lib.emptyError(res, 400, "bad room code");

  const nickname = lib.sanitizeNickname(body.nickname);
  const room = await lib.kvGetRoom(code);
  if (!room) return lib.emptyError(res, 404, "room not found");
  if (room.status !== "lobby") return lib.emptyError(res, 409, "比赛已经开始");
  if (room.players.length >= lib.MAX_PLAYERS) return lib.emptyError(res, 409, "房间已满");

  const playerId = lib.genPlayerId();
  room.players.push({
    id: playerId,
    nickname,
    score: 0,
    total: 0,
    streak: 0,
    lastSeen: Date.now(),
    answered: false,
    pair: null,
    lastResult: null,
    seen: [],
  });
  lib.bump(room);
  try {
    await lib.kvSetRoom(room);
  } catch (err) {
    return lib.emptyError(res, 502, "KV write failed");
  }

  lib.jsonResponse(res, 200, {
    ok: true,
    code: room.code,
    token: playerId,
    room: lib.publicRoom(room, playerId),
    game: lib.publicGameState(room, playerId),
  });
};
