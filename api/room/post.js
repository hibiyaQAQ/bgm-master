const lib = require("./_lib");

function endRoom(room, reason) {
  room.status = "ended";
  room.reveal = room.reveal && room.reveal.pair ? room.reveal : { reason };
}

function maybeTimedExpired(room) {
  if (room.mode !== "timed") return false;
  if (!room.endsAt) return false;
  if (Date.now() < room.endsAt) return false;
  endRoom(room, "时间到");
  return true;
}

function handleUpdateSettings(room, token, body) {
  if (!lib.isHost(room, token)) return { status: 403, error: "只有房主可以修改设置" };
  if (room.status !== "lobby") return { status: 409, error: "比赛进行中，不能修改" };
  if (body.settings !== undefined) room.settings = lib.sanitizeSettings(body.settings);
  if (body.mode !== undefined) room.mode = lib.sanitizeMode(body.mode);
  if (body.classicRounds !== undefined) room.classicRounds = lib.sanitizeClassicRounds(body.classicRounds);
  if (body.timedSeconds !== undefined) room.timedSeconds = lib.sanitizeTimedSeconds(body.timedSeconds);
  room.poolCount = lib.filterGalgame(room.settings).length;
  return { status: 200 };
}

function handleStartGame(room, token) {
  if (!lib.isHost(room, token)) return { status: 403, error: "只有房主可以开始" };
  if (room.status !== "lobby" && room.status !== "ended") return { status: 409, error: "比赛已经开始" };
  const filtered = lib.filterGalgame(room.settings);
  if (filtered.length < 2) return { status: 409, error: "符合条件的游戏太少" };
  const pool = lib.shrinkPool(filtered).map(lib.compactGame);
  room.pool = pool;
  room.poolCount = filtered.length;
  for (const p of room.players) {
    p.score = 0;
    p.total = 0;
    p.streak = 0;
    p.answered = false;
    p.lastResult = null;
    p.pair = null;
    p.seen = [];
  }
  room.round = 1;
  room.answers = {};
  room.reveal = null;
  room.bannedIds = [];

  if (room.mode === "timed") {
    room.status = "question";
    room.startAt = Date.now();
    room.durationMs = room.timedSeconds * 1000;
    room.endsAt = room.startAt + room.durationMs;
    for (const p of room.players) {
      const pair = lib.pickPair(pool, new Set(p.seen));
      p.pair = pair;
      if (pair) p.seen.push(pair.left.id, pair.right.id);
    }
  } else {
    room.status = "question";
    room.startAt = null;
    room.durationMs = null;
    room.endsAt = null;
    const pair = lib.pickPair(pool, new Set());
    if (!pair) return { status: 409, error: "无法生成题目" };
    room.bannedIds = [pair.left.id, pair.right.id];
    room.pair = pair;
  }
  return { status: 200 };
}

function handleAnswer(room, token, body) {
  const player = lib.findPlayer(room, token);
  if (!player) return { status: 403, error: "no such player" };
  const side = body.side === "right" ? "right" : "left";

  if (room.mode === "timed") {
    if (room.status !== "question") return { status: 409, error: "不在答题状态" };
    if (!room.endsAt || Date.now() >= room.endsAt) {
      endRoom(room, "时间到");
      return { status: 200 };
    }
    if (!player.pair) return { status: 409, error: "无题目" };
    const result = lib.judge(player.pair, side);
    player.total += 1;
    if (result.correct) {
      player.score += 1;
      player.streak += 1;
    } else {
      player.streak = 0;
    }
    player.lastResult = {
      selectedSide: side,
      ...result,
      pair: lib.publicPair(player.pair, true),
    };
    const next = lib.pickPair(room.pool, new Set(player.seen));
    if (next) {
      player.pair = next;
      player.seen.push(next.left.id, next.right.id);
    } else {
      player.pair = null;
    }
    room.round = Math.max(room.round, player.total + 1);
    return { status: 200 };
  }

  // classic
  if (room.status !== "question") return { status: 409, error: "不在答题状态" };
  if (!room.pair) return { status: 409, error: "无题目" };
  if (room.answers[player.id]) return { status: 409, error: "已经答过本题" };
  const result = lib.judge(room.pair, side);
  room.answers[player.id] = { selectedSide: side, ...result };
  player.answered = true;

  const everyone = room.players.every((p) => room.answers[p.id]);
  if (everyone) {
    for (const p of room.players) {
      const ans = room.answers[p.id];
      if (!ans) continue;
      p.total += 1;
      if (ans.correct) {
        p.score += 1;
        p.streak += 1;
      } else {
        p.streak = 0;
      }
    }
    room.status = "reveal";
    room.reveal = {
      pair: lib.publicPair(room.pair, true),
      answers: { ...room.answers },
      revealedAt: Date.now(),
    };
  }
  return { status: 200 };
}

function handleAdvance(room, token) {
  if (!lib.isHost(room, token)) return { status: 403, error: "只有房主可以推进" };
  if (room.status !== "reveal" || room.mode !== "classic") return { status: 409, error: "不在揭晓阶段" };
  if (room.round >= room.classicRounds) {
    endRoom(room, "比赛结束");
    return { status: 200 };
  }
  room.round += 1;
  room.status = "question";
  room.reveal = null;
  room.answers = {};
  for (const p of room.players) p.answered = false;
  const banned = new Set(room.bannedIds || []);
  const pair = lib.pickPair(room.pool, banned);
  if (!pair) {
    endRoom(room, "题库用完");
    return { status: 200 };
  }
  room.bannedIds = [...banned, pair.left.id, pair.right.id];
  room.pair = pair;
  return { status: 200 };
}

function handleReturnToLobby(room, token) {
  if (!lib.isHost(room, token)) return { status: 403, error: "只有房主可以重置" };
  if (room.status !== "ended") return { status: 409, error: "比赛未结束" };
  room.status = "lobby";
  room.round = 0;
  room.pair = null;
  room.pool = [];
  room.bannedIds = [];
  room.answers = {};
  room.reveal = null;
  room.startAt = null;
  room.endsAt = null;
  room.durationMs = null;
  for (const p of room.players) {
    p.pair = null;
    p.lastResult = null;
    p.answered = false;
    p.score = 0;
    p.total = 0;
    p.streak = 0;
    p.seen = [];
  }
  return { status: 200 };
}

function handleUpdateNickname(room, token, body) {
  const player = lib.findPlayer(room, token);
  if (!player) return { status: 403, error: "no such player" };
  player.nickname = lib.sanitizeNickname(body.nickname);
  return { status: 200 };
}

function removePlayer(room, token) {
  const idx = room.players.findIndex((p) => p.id === token);
  if (idx < 0) return false;
  room.players.splice(idx, 1);
  delete room.answers[token];
  if (room.hostId === token && room.players.length) {
    room.hostId = room.players[0].id;
  }
  return true;
}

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
  const token = String(body.token || "");
  const action = String(body.action || "");
  if (!/^[A-Z0-9]{4,8}$/.test(code)) return lib.emptyError(res, 400, "bad code");
  if (!token) return lib.emptyError(res, 400, "missing token");

  let room;
  try {
    room = await lib.kvGetRoom(code);
  } catch (err) {
    return lib.emptyError(res, 502, "KV read failed");
  }
  if (!room) return lib.emptyError(res, 404, "room not found");

  if (action !== "leaveRoom") {
    const me = lib.findPlayer(room, token);
    if (!me) return lib.emptyError(res, 403, "not a member");
    me.lastSeen = Date.now();
  }

  maybeTimedExpired(room);

  let resp = { status: 200 };
  switch (action) {
    case "updateSettings":
      resp = handleUpdateSettings(room, token, body);
      break;
    case "startGame":
      resp = handleStartGame(room, token);
      break;
    case "answer":
      resp = handleAnswer(room, token, body);
      break;
    case "advance":
      resp = handleAdvance(room, token);
      break;
    case "returnToLobby":
      resp = handleReturnToLobby(room, token);
      break;
    case "updateNickname":
      resp = handleUpdateNickname(room, token, body);
      break;
    case "leaveRoom": {
      const removed = removePlayer(room, token);
      if (!removed) {
        return lib.jsonResponse(res, 200, { ok: true });
      }
      if (room.players.length === 0) {
        try {
          await lib.kvDelRoom(code);
        } catch (err) {
          // 忽略
        }
        return lib.jsonResponse(res, 200, { ok: true });
      }
      break;
    }
    default:
      return lib.emptyError(res, 400, "unknown action");
  }

  if (resp.status !== 200) {
    return lib.emptyError(res, resp.status, resp.error || "error");
  }

  lib.bump(room);
  try {
    await lib.kvSetRoom(room);
  } catch (err) {
    return lib.emptyError(res, 502, "KV write failed");
  }

  return lib.jsonResponse(res, 200, {
    ok: true,
    room: lib.publicRoom(room, token),
    game: lib.publicGameState(room, token),
  });
};
