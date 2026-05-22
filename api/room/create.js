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

  const nickname = lib.sanitizeNickname(body.nickname);
  const mode = lib.sanitizeMode(body.mode);
  const settings = lib.sanitizeSettings(body.settings);
  const classicRounds = lib.sanitizeClassicRounds(body.classicRounds ?? body.length);
  const timedSeconds = lib.sanitizeTimedSeconds(body.timedSeconds ?? body.length);

  const filtered = lib.filterGalgame(settings);
  const poolCount = filtered.length;

  // 尝试 5 次找一个未占用房间码
  let room = null;
  let chosenCode = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = lib.genRoomCode();
    const hostId = lib.genPlayerId();
    const candidate = lib.freshRoom({
      code,
      hostId,
      hostNickname: nickname,
      mode,
      settings,
      classicRounds,
      timedSeconds,
      poolCount,
    });
    try {
      const ok = await lib.kvSetRoomIfAbsent(candidate);
      if (ok) {
        room = candidate;
        chosenCode = code;
        break;
      }
    } catch (err) {
      return lib.emptyError(res, 502, "KV write failed");
    }
  }

  if (!room) return lib.emptyError(res, 503, "no room code available");

  lib.jsonResponse(res, 200, {
    ok: true,
    code: chosenCode,
    token: room.hostId,
    room: lib.publicRoom(room, room.hostId),
    game: null,
  });
};
