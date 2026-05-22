// 联机房间公共库：KV 读写、题库筛选、状态机推进
// 直接走 Upstash REST，避免引入 npm 包，保留项目「无构建」原则

const path = require("path");
const fs = require("fs");

const KV_URL = process.env.KV_REST_API_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || "";

const ROOM_TTL_SECONDS = 7200; // 2 小时
const MAX_PLAYERS = 8;
const POOL_CAP = 800; // 单个房间快照最多保留多少条候选游戏，控制 KV 体积
const MIN_VOTES_LIMIT = [20, 5000];
const SCORE_LIMIT = [0, 10];
const YEAR_LIMIT = [1996, 2030];
const CLASSIC_ROUND_LIMIT = [1, 50];
const TIMED_SECONDS_LIMIT = [30, 600];

const EXCLUDE_KEYS = ["guochan", "fd", "doujin", "short", "otome", "r18", "allages"];
const RANKING_VALUES = ["all", "top500", "top2000", "middle", "deep"];
const MODE_VALUES = ["classic", "timed"];

const BANNED_IDS = new Set([
  150955, 185761, 190704, 226677, 231647, 262162, 278429, 339266, 303399, 321117,
  381212, 386475, 236657, 467909, 488960, 425587, 449154, 529995, 518413, 567417,
]);

let cachedAllGames = null;
let cachedDataDate = "";

function isKvReady() {
  return Boolean(KV_URL && KV_TOKEN);
}

function loadGalgameSync() {
  if (cachedAllGames) return cachedAllGames;
  const listPath = path.join(process.cwd(), "data", "galgame_list.json");
  const metaPath = path.join(process.cwd(), "data", "galgame_meta.json");
  cachedAllGames = JSON.parse(fs.readFileSync(listPath, "utf8"));
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    cachedDataDate = meta.collected_at || "";
  } catch (err) {
    cachedDataDate = "";
  }
  return cachedAllGames;
}

function getDataDate() {
  if (!cachedAllGames) loadGalgameSync();
  return cachedDataDate;
}

async function kvCommand(args) {
  if (!isKvReady()) throw new Error("KV not configured");
  const res = await fetch(KV_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`KV error ${res.status}`);
  const data = await res.json();
  return data.result;
}

async function kvGetRoom(code) {
  const result = await kvCommand(["GET", `room:${code}`]);
  if (!result) return null;
  try {
    return JSON.parse(result);
  } catch (err) {
    return null;
  }
}

async function kvSetRoom(room) {
  const body = JSON.stringify(room);
  await kvCommand(["SET", `room:${room.code}`, body, "EX", String(ROOM_TTL_SECONDS)]);
}

async function kvSetRoomIfAbsent(room) {
  const body = JSON.stringify(room);
  const result = await kvCommand(["SET", `room:${room.code}`, body, "NX", "EX", String(ROOM_TTL_SECONDS)]);
  return result === "OK";
}

async function kvDelRoom(code) {
  await kvCommand(["DEL", `room:${code}`]);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      resolve(req.body);
      return;
    }
    let chunks = "";
    req.on("data", (chunk) => {
      chunks += chunk.toString("utf8");
      if (chunks.length > 64 * 1024) reject(new Error("body too large"));
    });
    req.on("end", () => {
      if (!chunks) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(chunks));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function clampInt(value, lo, hi, fallback) {
  const num = Number.parseInt(String(value), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(lo, Math.min(hi, num));
}

function clampFloat(value, lo, hi, fallback) {
  const num = Number.parseFloat(String(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.max(lo, Math.min(hi, num));
}

function defaultExcludes() {
  return {
    guochan: false,
    fd: false,
    doujin: false,
    short: false,
    otome: true,
    r18: false,
    allages: false,
  };
}

function defaultSettings() {
  return {
    minVotes: 50,
    scoreMin: 0,
    scoreMax: 10,
    yearMin: 1996,
    yearMax: new Date().getFullYear(),
    ranking: "all",
    excludes: defaultExcludes(),
  };
}

function sanitizeSettings(raw) {
  const fallback = defaultSettings();
  if (!raw || typeof raw !== "object") return fallback;
  const result = {
    minVotes: clampInt(raw.minVotes, MIN_VOTES_LIMIT[0], MIN_VOTES_LIMIT[1], fallback.minVotes),
    scoreMin: clampFloat(raw.scoreMin, SCORE_LIMIT[0], SCORE_LIMIT[1], fallback.scoreMin),
    scoreMax: clampFloat(raw.scoreMax, SCORE_LIMIT[0], SCORE_LIMIT[1], fallback.scoreMax),
    yearMin: clampInt(raw.yearMin, YEAR_LIMIT[0], YEAR_LIMIT[1], fallback.yearMin),
    yearMax: clampInt(raw.yearMax, YEAR_LIMIT[0], YEAR_LIMIT[1], fallback.yearMax),
    ranking: RANKING_VALUES.includes(raw.ranking) ? raw.ranking : fallback.ranking,
    excludes: { ...fallback.excludes },
  };
  if (raw.excludes && typeof raw.excludes === "object") {
    for (const key of EXCLUDE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw.excludes, key)) {
        result.excludes[key] = Boolean(raw.excludes[key]);
      }
    }
  }
  if (result.scoreMin > result.scoreMax) [result.scoreMin, result.scoreMax] = [result.scoreMax, result.scoreMin];
  if (result.yearMin > result.yearMax) [result.yearMin, result.yearMax] = [result.yearMax, result.yearMin];
  return result;
}

function sanitizeMode(value) {
  return value === "timed" ? "timed" : "classic";
}

function sanitizeClassicRounds(value) {
  return clampInt(value, CLASSIC_ROUND_LIMIT[0], CLASSIC_ROUND_LIMIT[1], 10);
}

function sanitizeTimedSeconds(value) {
  return clampInt(value, TIMED_SECONDS_LIMIT[0], TIMED_SECONDS_LIMIT[1], 90);
}

function sanitizeNickname(value) {
  const trimmed = String(value || "").trim().slice(0, 16);
  return trimmed || "鉴分员";
}

function tagsOf(item) {
  return Array.isArray(item.tags) ? item.tags : [];
}

function tagMatches(item, list) {
  const tags = tagsOf(item);
  return list.some((tag) => tags.includes(tag));
}

function isExcluded(item, settings) {
  const ex = settings.excludes || {};
  if (ex.guochan && tagMatches(item, ["国产"])) return true;
  if (ex.fd && tagMatches(item, ["FD", "FanDisc", "Fan Disk"])) return true;
  if (ex.doujin && tagMatches(item, ["同人"])) return true;
  if (ex.short && tagMatches(item, ["短篇"])) return true;
  if (ex.otome && tagMatches(item, ["乙女", "BL", "女性向"])) return true;
  if (ex.r18 && tagMatches(item, ["R18", "拔作", "抜きゲー"])) return true;
  if (ex.allages && tagMatches(item, ["全年龄"])) return true;
  return false;
}

function passesRanking(item, ranking) {
  if (ranking === "top500") return item.rank && item.rank <= 500;
  if (ranking === "top2000") return item.rank && item.rank <= 2000;
  if (ranking === "middle") return item.rank && item.rank >= 1200 && item.rank <= 4500;
  if (ranking === "deep") return item.rank && item.rank >= 4500;
  return true;
}

function filterGalgame(settings) {
  const all = loadGalgameSync();
  const dataDate = getDataDate();
  const noLowerBound = settings.yearMin <= 1996;
  return all.filter((item) => {
    if (BANNED_IDS.has(item.id)) return false;
    if (!Number.isFinite(item.score)) return false;
    if (item.vote_count < settings.minVotes) return false;
    if (item.score < settings.scoreMin || item.score > settings.scoreMax) return false;
    if (item.air_date) {
      const monthKey = item.air_date.substring(0, 7);
      if (!noLowerBound && monthKey < `${settings.yearMin}-01`) return false;
      if (monthKey > `${settings.yearMax}-12`) return false;
    }
    if (dataDate && item.air_date && item.air_date > dataDate) return false;
    if (isExcluded(item, settings)) return false;
    if (!passesRanking(item, settings.ranking)) return false;
    return true;
  });
}

function shrinkPool(pool) {
  if (pool.length <= POOL_CAP) return pool;
  // 随机抽样到 POOL_CAP，避免 KV 体积过大
  const result = pool.slice();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result.slice(0, POOL_CAP);
}

function compactGame(item) {
  return {
    id: item.id,
    name: item.name,
    name_cn: item.name_cn,
    score: item.score,
    rank: item.rank ?? null,
    vote_count: item.vote_count,
    image_url: item.image_url || "",
    air_date: item.air_date || "",
    info: item.info || "",
  };
}

function publicGame(item, withScore) {
  const base = {
    id: item.id,
    name: item.name,
    name_cn: item.name_cn,
    rank: item.rank ?? null,
    vote_count: item.vote_count,
    image_url: item.image_url || "",
    air_date: item.air_date || "",
    info: item.info || "",
  };
  if (withScore) base.score = item.score;
  return base;
}

function publicPair(pair, reveal) {
  if (!pair) return null;
  return {
    left: publicGame(pair.left, !!reveal),
    right: publicGame(pair.right, !!reveal),
  };
}

function pickPair(pool, banned) {
  if (!pool || pool.length < 2) return null;
  const bannedSet = banned instanceof Set ? banned : new Set(banned || []);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const a = pool[Math.floor(Math.random() * pool.length)];
    const b = pool[Math.floor(Math.random() * pool.length)];
    if (!a || !b || a.id === b.id) continue;
    if (a.score === b.score) continue;
    if (bannedSet.has(a.id) || bannedSet.has(b.id)) continue;
    return { left: a, right: b };
  }
  // 退化：放宽 banned 限制
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const a = pool[Math.floor(Math.random() * pool.length)];
    const b = pool[Math.floor(Math.random() * pool.length)];
    if (!a || !b || a.id === b.id) continue;
    if (a.score === b.score) continue;
    return { left: a, right: b };
  }
  return null;
}

function genRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}

function genPlayerId() {
  // 简易 UUID
  const bytes = new Array(16).fill(0).map(() => Math.floor(Math.random() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function freshRoom({ code, hostId, hostNickname, mode, settings, classicRounds, timedSeconds, poolCount }) {
  return {
    code,
    version: 1,
    hostId,
    status: "lobby",
    mode,
    classicRounds,
    timedSeconds,
    settings,
    poolCount,
    players: [
      {
        id: hostId,
        nickname: hostNickname,
        score: 0,
        total: 0,
        streak: 0,
        lastSeen: Date.now(),
        answered: false,
        pair: null,
        lastResult: null,
        seen: [],
      },
    ],
    round: 0,
    pair: null,
    answers: {},
    reveal: null,
    startAt: null,
    durationMs: null,
    endsAt: null,
    pool: [],
    createdAt: Date.now(),
  };
}

function findPlayer(room, token) {
  if (!token) return null;
  return room.players.find((p) => p.id === token) || null;
}

function publicPlayers(room) {
  return room.players.map((p) => ({
    id: p.id,
    nickname: p.nickname,
    isHost: p.id === room.hostId,
    score: p.score,
    total: p.total,
    streak: p.streak,
    answered: !!room.answers[p.id],
  }));
}

function publicRoom(room, viewerId) {
  return {
    code: room.code,
    version: room.version,
    youId: viewerId,
    hostId: room.hostId,
    status: room.status,
    mode: room.mode,
    classicRounds: room.classicRounds,
    timedSeconds: room.timedSeconds,
    settings: room.settings,
    poolCount: room.poolCount,
    players: publicPlayers(room),
  };
}

function publicGameState(room, viewerId) {
  if (room.status === "lobby") return null;
  const reveal = room.status === "reveal" || room.status === "ended";
  const viewer = room.players.find((p) => p.id === viewerId);
  const pair = room.mode === "timed" ? viewer?.pair : room.pair;
  let selectedSide = null;
  if (room.mode === "classic") {
    selectedSide = room.answers[viewerId]?.selectedSide ?? null;
  }
  let revealPayload = null;
  if (room.mode === "classic") {
    revealPayload = reveal ? room.reveal : null;
  } else {
    revealPayload = viewer?.lastResult ?? null;
  }
  return {
    status: room.status,
    mode: room.mode,
    round: room.round,
    classicRounds: room.classicRounds,
    timedSeconds: room.timedSeconds,
    startAt: room.startAt,
    endsAt: room.endsAt,
    durationMs: room.durationMs,
    pair: publicPair(pair, reveal && room.mode === "classic"),
    selectedSide,
    reveal: revealPayload,
    // 限时结束后给所有人看排名
    final: room.status === "ended" ? room.players.map((p) => ({
      id: p.id,
      nickname: p.nickname,
      score: p.score,
      total: p.total,
      streak: p.streak,
    })).sort((a, b) => b.score - a.score || b.streak - a.streak || a.total - b.total) : null,
  };
}

function judge(pair, side) {
  const winningSide = pair.left.score > pair.right.score ? "left" : "right";
  return {
    correct: side === winningSide,
    winningSide,
    diff: Math.round(Math.abs(pair.left.score - pair.right.score) * 10) / 10,
  };
}

function isHost(room, token) {
  return room.hostId === token;
}

function bump(room) {
  room.version = (room.version || 0) + 1;
}

function emptyError(res, status, message) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: false, error: message }));
}

function jsonResponse(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  KV_TTL: ROOM_TTL_SECONDS,
  MAX_PLAYERS,
  POOL_CAP,
  CLASSIC_ROUND_LIMIT,
  TIMED_SECONDS_LIMIT,
  isKvReady,
  loadGalgameSync,
  kvGetRoom,
  kvSetRoom,
  kvSetRoomIfAbsent,
  kvDelRoom,
  readJsonBody,
  sanitizeSettings,
  sanitizeMode,
  sanitizeClassicRounds,
  sanitizeTimedSeconds,
  sanitizeNickname,
  filterGalgame,
  shrinkPool,
  compactGame,
  publicPair,
  pickPair,
  genRoomCode,
  genPlayerId,
  freshRoom,
  findPlayer,
  publicRoom,
  publicGameState,
  judge,
  isHost,
  bump,
  emptyError,
  jsonResponse,
  sleep,
  defaultSettings,
};
