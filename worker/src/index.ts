type Mode = 'classic' | 'timed'
type RoomStatus = 'lobby' | 'question' | 'reveal' | 'ended'
type Side = 'left' | 'right'
type RankingFilter = 'all' | 'top500' | 'top2000' | 'middle' | 'deep'
type ExcludeKey = 'guochan' | 'fd' | 'doujin' | 'short' | 'otome' | 'r18' | 'allages'

interface Env {
  ROOM_HUB: DurableObjectNamespace
  SEED_URL?: string
}

interface Settings {
  minVotes: number
  scoreMin: number
  scoreMax: number
  yearMin: number
  yearMax: number
  ranking: RankingFilter
  excludes: Record<ExcludeKey, boolean>
}

interface Galgame {
  id: number
  name: string
  name_cn: string
  score: number
  rank: number | null
  vote_count: number
  image_url: string
  air_date: string
  info: string
  tags: string[]
}

interface RoundPair {
  left: Galgame
  right: Galgame
}

interface Player {
  id: string
  ws: WebSocket
  nickname: string
  score: number
  total: number
  streak: number
  pair: RoundPair | null
  lastResult: unknown
  seen: Set<number>
}

interface AnswerResult {
  selectedSide: Side
  correct: boolean
  winningSide: Side
  diff: number
}

interface Room {
  code: string
  hostId: string
  status: RoomStatus
  mode: Mode
  settings: Settings
  classicRounds: number
  timedSeconds: number
  poolCount: number
  players: Map<string, Player>
  answers: Map<string, AnswerResult>
  round: number
  pair: RoundPair | null
  pool: Galgame[]
  banned: Set<number>
  reveal: unknown
  startAt: number | null
  durationMs: number | null
  endsAt: number | null
  timer: ReturnType<typeof setTimeout> | null
  advanceTimer: ReturnType<typeof setTimeout> | null
}

const MAX_PLAYERS = 8
const POOL_CAP = 800
const ADVANCE_DELAY_MS = 1500
const currentYear = new Date().getFullYear()

const BANNED_IDS = new Set<number>([
  150955, 185761, 190704, 226677, 231647, 262162, 278429, 339266, 303399, 321117,
  381212, 386475, 236657, 467909, 488960, 425587, 449154, 529995, 518413, 567417,
])

const excludeTags: Record<ExcludeKey, string[]> = {
  guochan: ['国产'],
  fd: ['FD', 'FanDisc', 'Fan Disk'],
  doujin: ['同人'],
  short: ['短篇'],
  otome: ['乙女', 'BL', '女性向'],
  r18: ['R18', '拔作', '抜きゲー'],
  allages: ['全年龄'],
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/ws') && !url.pathname.startsWith('/websocket')) {
      return new Response('Not found', { status: 404 })
    }
    const id = env.ROOM_HUB.idFromName('global-room-hub')
    return env.ROOM_HUB.get(id).fetch(request)
  },
}

export class RoomHub {
  private state: DurableObjectState
  private env: Env
  private rooms = new Map<string, Room>()
  private clients = new Map<WebSocket, { roomCode: string; playerId: string }>()
  private allGames: Galgame[] = []
  private gamesPromise: Promise<Galgame[]> | null = null

  constructor(state: DurableObjectState, env: Env) {
    this.state = state
    this.env = env
  }

  async fetch(request: Request) {
    const upgradeHeader = request.headers.get('upgrade')
    if (upgradeHeader?.toLowerCase() === 'websocket') {
      await this.loadGalgameSeed(request)
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      server.accept()
      this.open(server)
      return new Response(null, { status: 101, webSocket: client })
    }

    await this.loadGalgameSeed(request)
    return Response.json(
      {
        ok: true,
        rooms: this.rooms.size,
        endpoint: '/ws',
        seedLoaded: this.allGames.length,
      },
      { status: 426, headers: { upgrade: 'websocket', 'access-control-allow-origin': '*' } },
    )
  }

  private async loadGalgameSeed(request: Request) {
    if (this.allGames.length) return this.allGames
    if (!this.gamesPromise) {
      const seedUrl = this.env.SEED_URL || `${new URL(request.url).origin}/data/galgame_list.json`
      this.gamesPromise = fetch(seedUrl)
        .then(async (response) => {
          if (!response.ok) throw new Error(`Failed to load galgame seed: HTTP ${response.status}`)
          const data = (await response.json()) as Galgame[]
          this.allGames = data
          return data
        })
        .catch((err) => {
          this.gamesPromise = null
          throw err
        })
    }
    return this.gamesPromise
  }

  private open(ws: WebSocket) {
    this.send(ws, { type: 'connected' })
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      this.handleMessage(ws, event.data)
    })
    ws.addEventListener('close', () => this.leave(ws))
    ws.addEventListener('error', () => this.leave(ws))
  }

  private handleMessage(ws: WebSocket, raw: string) {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(raw) as Record<string, unknown>
    } catch {
      this.send(ws, { type: 'error', message: '消息格式不正确。' })
      return
    }
    const type = payload.type
    if (type === 'createRoom') return this.createRoom(ws, payload)
    if (type === 'joinRoom') return this.joinRoom(ws, payload)
    if (type === 'startGame') return this.startGame(ws)
    if (type === 'answer') return this.answer(ws, payload)
    if (type === 'advance') return this.advanceClassic(ws)
    if (type === 'returnToLobby') return this.returnToLobby(ws)
    if (type === 'updateNickname') return this.updateNickname(ws, payload)
    if (type === 'leaveRoom') return this.leave(ws)
    if (type === 'updateSettings') {
      const room = this.findRoomFor(ws)
      if (!room) return
      if (!this.requireHost(ws, room)) return
      this.applyRoomSettings(room, payload)
      this.broadcastRoom(room)
      return
    }
  }

  private defaultSettings(): Settings {
    return {
      minVotes: 50,
      scoreMin: 0,
      scoreMax: 10,
      yearMin: 1996,
      yearMax: currentYear,
      ranking: 'all',
      excludes: { guochan: false, fd: false, doujin: false, short: false, otome: true, r18: false, allages: false },
    }
  }

  private sanitizeSettings(raw: Partial<Settings> | undefined): Settings {
    const fallback = this.defaultSettings()
    const minVotes = Number.parseInt(String(raw?.minVotes), 10)
    const scoreMin = Number.parseFloat(String(raw?.scoreMin))
    const scoreMax = Number.parseFloat(String(raw?.scoreMax))
    const yearMin = Number.parseInt(String(raw?.yearMin), 10)
    const yearMax = Number.parseInt(String(raw?.yearMax), 10)
    const next: Settings = {
      minVotes: Number.isFinite(minVotes) ? Math.max(20, Math.min(5000, minVotes)) : fallback.minVotes,
      scoreMin: Number.isFinite(scoreMin) ? Math.max(0, Math.min(10, scoreMin)) : fallback.scoreMin,
      scoreMax: Number.isFinite(scoreMax) ? Math.max(0, Math.min(10, scoreMax)) : fallback.scoreMax,
      yearMin: Number.isFinite(yearMin) ? Math.max(1996, Math.min(2030, yearMin)) : fallback.yearMin,
      yearMax: Number.isFinite(yearMax) ? Math.max(1996, Math.min(2030, yearMax)) : fallback.yearMax,
      ranking: (['all', 'top500', 'top2000', 'middle', 'deep'] as RankingFilter[]).includes(raw?.ranking as RankingFilter)
        ? (raw?.ranking as RankingFilter)
        : fallback.ranking,
      excludes: { ...fallback.excludes },
    }
    if (raw?.excludes) {
      for (const key of Object.keys(next.excludes) as ExcludeKey[]) {
        if (Object.prototype.hasOwnProperty.call(raw.excludes, key)) {
          next.excludes[key] = Boolean(raw.excludes[key])
        }
      }
    }
    if (next.scoreMin > next.scoreMax) [next.scoreMin, next.scoreMax] = [next.scoreMax, next.scoreMin]
    if (next.yearMin > next.yearMax) [next.yearMin, next.yearMax] = [next.yearMax, next.yearMin]
    return next
  }

  private sanitizeMode(value: unknown): Mode {
    return value === 'timed' ? 'timed' : 'classic'
  }

  private sanitizeClassicRounds(value: unknown) {
    const num = Number.parseInt(String(value), 10)
    return Number.isFinite(num) ? Math.max(1, Math.min(50, num)) : 10
  }

  private sanitizeTimedSeconds(value: unknown) {
    const num = Number.parseInt(String(value), 10)
    return Number.isFinite(num) ? Math.max(30, Math.min(600, num)) : 90
  }

  private tagsOf(item: Galgame) {
    return Array.isArray(item.tags) ? item.tags : []
  }

  private isExcluded(item: Galgame, settings: Settings) {
    const tags = this.tagsOf(item)
    for (const key of Object.keys(settings.excludes) as ExcludeKey[]) {
      if (!settings.excludes[key]) continue
      if (excludeTags[key].some((tag) => tags.includes(tag))) return true
    }
    return false
  }

  private passesRanking(item: Galgame, ranking: RankingFilter) {
    if (ranking === 'top500') return item.rank !== null && item.rank <= 500
    if (ranking === 'top2000') return item.rank !== null && item.rank <= 2000
    if (ranking === 'middle') return item.rank !== null && item.rank >= 1200 && item.rank <= 4500
    if (ranking === 'deep') return item.rank !== null && item.rank >= 4500
    return true
  }

  private filterGames(settings: Settings) {
    const noLowerBound = settings.yearMin <= 1996
    return this.allGames.filter((item) => {
      if (BANNED_IDS.has(item.id)) return false
      if (!Number.isFinite(item.score)) return false
      if (item.vote_count < settings.minVotes) return false
      if (item.score < settings.scoreMin || item.score > settings.scoreMax) return false
      if (item.air_date) {
        const monthKey = item.air_date.substring(0, 7)
        if (!noLowerBound && monthKey < `${settings.yearMin}-01`) return false
        if (monthKey > `${settings.yearMax}-12`) return false
      }
      if (this.isExcluded(item, settings)) return false
      if (!this.passesRanking(item, settings.ranking)) return false
      return true
    })
  }

  private shrinkPool(pool: Galgame[]) {
    if (pool.length <= POOL_CAP) return pool
    const shuffled = pool.slice()
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
    }
    return shuffled.slice(0, POOL_CAP)
  }

  private roomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    let code = ''
    do {
      code = Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')
    } while (this.rooms.has(code))
    return code
  }

  private cleanNickname(value: unknown) {
    const nickname = String(value ?? '').trim().slice(0, 16)
    return nickname || '鉴分员'
  }

  private pickPair(pool: Galgame[], banned: Set<number>): RoundPair | null {
    if (pool.length < 2) return null
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const a = pool[Math.floor(Math.random() * pool.length)]
      const b = pool[Math.floor(Math.random() * pool.length)]
      if (!a || !b || a.id === b.id) continue
      if (a.score === b.score) continue
      if (banned.has(a.id) || banned.has(b.id)) continue
      return { left: a, right: b }
    }
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const a = pool[Math.floor(Math.random() * pool.length)]
      const b = pool[Math.floor(Math.random() * pool.length)]
      if (!a || !b || a.id === b.id) continue
      if (a.score === b.score) continue
      return { left: a, right: b }
    }
    return null
  }

  private judge(pair: RoundPair, side: Side) {
    const winningSide: Side = pair.left.score > pair.right.score ? 'left' : 'right'
    return {
      correct: side === winningSide,
      winningSide,
      diff: Math.round(Math.abs(pair.left.score - pair.right.score) * 10) / 10,
    }
  }

  private publicGame(item: Galgame, withScore: boolean) {
    const base: Record<string, unknown> = {
      id: item.id,
      name: item.name,
      name_cn: item.name_cn,
      rank: item.rank ?? null,
      vote_count: item.vote_count,
      image_url: item.image_url || '',
      air_date: item.air_date || '',
      info: item.info || '',
    }
    if (withScore) base.score = item.score
    return base
  }

  private publicPair(pair: RoundPair | null, reveal = false) {
    if (!pair) return null
    return { left: this.publicGame(pair.left, reveal), right: this.publicGame(pair.right, reveal) }
  }

  private publicPlayers(room: Room) {
    return [...room.players.values()].map((player) => ({
      id: player.id,
      nickname: player.nickname,
      isHost: player.id === room.hostId,
      score: player.score,
      total: player.total,
      streak: player.streak,
      answered: room.answers.has(player.id),
    }))
  }

  private send(ws: WebSocket, message: unknown) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
  }

  private findRoomFor(ws: WebSocket) {
    const client = this.clients.get(ws)
    return client?.roomCode ? this.rooms.get(client.roomCode) : null
  }

  private roomPayload(room: Room, viewerId: string) {
    return {
      code: room.code,
      youId: viewerId,
      hostId: room.hostId,
      status: room.status,
      mode: room.mode,
      classicRounds: room.classicRounds,
      timedSeconds: room.timedSeconds,
      settings: room.settings,
      poolCount: room.poolCount,
      players: this.publicPlayers(room),
    }
  }

  private gamePayload(room: Room, viewerId: string) {
    if (room.status === 'lobby') return null
    const reveal = room.status === 'reveal' || room.status === 'ended'
    const player = room.players.get(viewerId)
    const pair = room.mode === 'timed' ? player?.pair : room.pair
    const selectedSide = room.mode === 'classic' ? (room.answers.get(viewerId)?.selectedSide ?? null) : null
    return {
      status: room.status,
      mode: room.mode,
      round: room.round,
      classicRounds: room.classicRounds,
      timedSeconds: room.timedSeconds,
      startAt: room.startAt,
      endsAt: room.endsAt,
      durationMs: room.durationMs,
      pair: this.publicPair(pair ?? null, reveal && room.mode === 'classic'),
      selectedSide,
      reveal: room.mode === 'classic' && reveal ? room.reveal : player?.lastResult ?? null,
      final:
        room.status === 'ended'
          ? [...room.players.values()]
              .map((p) => ({ id: p.id, nickname: p.nickname, score: p.score, total: p.total, streak: p.streak }))
              .sort((a, b) => b.score - a.score || b.streak - a.streak || a.total - b.total)
          : null,
    }
  }

  private broadcastRoom(room: Room) {
    for (const player of room.players.values()) {
      this.send(player.ws, { type: 'roomState', room: this.roomPayload(room, player.id) })
      const game = this.gamePayload(room, player.id)
      if (game) this.send(player.ws, { type: 'gameState', game })
    }
  }

  private applyRoomSettings(room: Room, payload: Record<string, unknown>) {
    if (room.status !== 'lobby') return
    if (payload.mode !== undefined) room.mode = this.sanitizeMode(payload.mode)
    if (payload.settings !== undefined) room.settings = this.sanitizeSettings(payload.settings as Partial<Settings>)
    if (payload.classicRounds !== undefined) room.classicRounds = this.sanitizeClassicRounds(payload.classicRounds)
    if (payload.timedSeconds !== undefined) room.timedSeconds = this.sanitizeTimedSeconds(payload.timedSeconds)
    room.poolCount = this.filterGames(room.settings).length
  }

  private requireHost(ws: WebSocket, room: Room) {
    const client = this.clients.get(ws)
    if (!client || client.playerId !== room.hostId) {
      this.send(ws, { type: 'error', message: '只有房主可以操作比赛设置。' })
      return false
    }
    return true
  }

  private genPlayerId() {
    return crypto.randomUUID()
  }

  private attachPlayer(ws: WebSocket, room: Room, nickname: unknown, isHost = false) {
    const id = this.genPlayerId()
    const player: Player = {
      id,
      ws,
      nickname: this.cleanNickname(nickname),
      score: 0,
      total: 0,
      streak: 0,
      pair: null,
      lastResult: null,
      seen: new Set<number>(),
    }
    room.players.set(id, player)
    if (isHost) room.hostId = id
    this.clients.set(ws, { roomCode: room.code, playerId: id })
    this.send(ws, { type: 'joined', code: room.code, token: id })
    return player
  }

  private createRoom(ws: WebSocket, payload: Record<string, unknown>) {
    if (!this.allGames.length) {
      this.send(ws, { type: 'error', message: '题库尚未加载，稍后再试。' })
      return
    }
    const code = this.roomCode()
    const mode = this.sanitizeMode(payload.mode)
    const settings = this.sanitizeSettings(payload.settings as Partial<Settings>)
    const room: Room = {
      code,
      hostId: '',
      status: 'lobby',
      mode,
      settings,
      classicRounds: this.sanitizeClassicRounds(payload.classicRounds ?? payload.length),
      timedSeconds: this.sanitizeTimedSeconds(payload.timedSeconds ?? payload.length),
      poolCount: this.filterGames(settings).length,
      players: new Map(),
      answers: new Map(),
      round: 0,
      pair: null,
      pool: [],
      banned: new Set(),
      reveal: null,
      startAt: null,
      durationMs: null,
      endsAt: null,
      timer: null,
      advanceTimer: null,
    }
    this.rooms.set(code, room)
    this.attachPlayer(ws, room, payload.nickname, true)
    this.broadcastRoom(room)
  }

  private joinRoom(ws: WebSocket, payload: Record<string, unknown>) {
    const code = String(payload.roomCode ?? payload.code ?? '').trim().toUpperCase()
    const room = this.rooms.get(code)
    if (!room) {
      this.send(ws, { type: 'error', message: '没有找到这个房间。' })
      return
    }
    if (room.players.size >= MAX_PLAYERS) {
      this.send(ws, { type: 'error', message: '房间已满。' })
      return
    }
    if (room.status !== 'lobby') {
      this.send(ws, { type: 'error', message: '比赛已经开始，暂时不能加入。' })
      return
    }
    this.attachPlayer(ws, room, payload.nickname)
    this.broadcastRoom(room)
  }

  private startGame(ws: WebSocket) {
    const room = this.findRoomFor(ws)
    if (!room || !this.requireHost(ws, room)) return
    const filtered = this.filterGames(room.settings)
    if (filtered.length < 2) {
      this.send(ws, { type: 'error', message: '当前筛选下题目不足。' })
      return
    }
    room.pool = this.shrinkPool(filtered)
    room.poolCount = filtered.length
    room.banned = new Set()
    for (const player of room.players.values()) {
      player.score = 0
      player.total = 0
      player.streak = 0
      player.lastResult = null
      player.pair = null
      player.seen = new Set()
    }
    room.status = 'question'
    room.round = 1
    room.reveal = null
    room.answers = new Map()
    if (room.timer) clearTimeout(room.timer)
    if (room.advanceTimer) clearTimeout(room.advanceTimer)
    room.timer = null
    room.advanceTimer = null

    if (room.mode === 'timed') {
      room.startAt = Date.now()
      room.durationMs = room.timedSeconds * 1000
      room.endsAt = room.startAt + room.durationMs
      for (const player of room.players.values()) {
        const pair = this.pickPair(room.pool, player.seen)
        player.pair = pair
        if (pair) {
          player.seen.add(pair.left.id)
          player.seen.add(pair.right.id)
        }
      }
      room.timer = setTimeout(() => this.endRoom(room, '时间到'), room.durationMs)
    } else {
      room.startAt = null
      room.durationMs = null
      room.endsAt = null
      const pair = this.pickPair(room.pool, room.banned)
      if (!pair) {
        this.endRoom(room, '无法生成题目')
        return
      }
      room.banned.add(pair.left.id)
      room.banned.add(pair.right.id)
      room.pair = pair
    }
    this.broadcastRoom(room)
  }

  private nextClassicQuestion(room: Room) {
    if (room.status !== 'reveal') return
    if (room.round >= room.classicRounds) {
      this.endRoom(room, '比赛结束')
      return
    }
    room.round += 1
    room.status = 'question'
    room.answers = new Map()
    room.reveal = null
    const pair = this.pickPair(room.pool, room.banned)
    if (!pair) {
      this.endRoom(room, '题库用完')
      return
    }
    room.banned.add(pair.left.id)
    room.banned.add(pair.right.id)
    room.pair = pair
    this.broadcastRoom(room)
  }

  private advanceClassic(ws: WebSocket) {
    const room = this.findRoomFor(ws)
    if (!room || !this.requireHost(ws, room)) return
    if (room.advanceTimer) clearTimeout(room.advanceTimer)
    room.advanceTimer = null
    this.nextClassicQuestion(room)
  }

  private endRoom(room: Room, reason: string) {
    if (room.timer) clearTimeout(room.timer)
    if (room.advanceTimer) clearTimeout(room.advanceTimer)
    room.timer = null
    room.advanceTimer = null
    room.status = 'ended'
    if (!room.reveal) room.reveal = { reason }
    this.broadcastRoom(room)
  }

  private returnToLobby(ws: WebSocket) {
    const room = this.findRoomFor(ws)
    if (!room || !this.requireHost(ws, room)) return
    if (room.status !== 'ended') return
    if (room.timer) clearTimeout(room.timer)
    if (room.advanceTimer) clearTimeout(room.advanceTimer)
    room.status = 'lobby'
    room.answers = new Map()
    room.round = 0
    room.pair = null
    room.pool = []
    room.banned = new Set()
    room.reveal = null
    room.startAt = null
    room.durationMs = null
    room.endsAt = null
    for (const player of room.players.values()) {
      player.pair = null
      player.lastResult = null
      player.seen = new Set()
    }
    this.broadcastRoom(room)
  }

  private answer(ws: WebSocket, payload: Record<string, unknown>) {
    const room = this.findRoomFor(ws)
    const client = this.clients.get(ws)
    const side: Side = payload.side === 'right' ? 'right' : 'left'
    if (!room || !client || room.status !== 'question') return
    const player = room.players.get(client.playerId)
    if (!player) return

    if (room.mode === 'timed') {
      if (!room.endsAt || Date.now() >= room.endsAt || !player.pair) {
        this.endRoom(room, '时间到')
        return
      }
      const result = this.judge(player.pair, side)
      player.total += 1
      if (result.correct) {
        player.score += 1
        player.streak += 1
      } else {
        player.streak = 0
      }
      player.lastResult = { selectedSide: side, ...result, pair: this.publicPair(player.pair, true) }
      const next = this.pickPair(room.pool, player.seen)
      player.pair = next
      if (next) {
        player.seen.add(next.left.id)
        player.seen.add(next.right.id)
      }
      room.round = Math.max(room.round, player.total + 1)
      this.send(player.ws, { type: 'gameState', game: this.gamePayload(room, player.id) })
      this.broadcastRoom(room)
      return
    }

    if (room.answers.has(player.id) || !room.pair) return
    const result = this.judge(room.pair, side)
    room.answers.set(player.id, { selectedSide: side, ...result })
    const allAnswered = [...room.players.keys()].every((id) => room.answers.has(id))
    if (allAnswered) {
      for (const id of room.players.keys()) {
        const answerResult = room.answers.get(id)
        const target = room.players.get(id)
        if (!answerResult || !target) continue
        target.total += 1
        if (answerResult.correct) {
          target.score += 1
          target.streak += 1
        } else {
          target.streak = 0
        }
      }
      room.status = 'reveal'
      room.reveal = {
        pair: this.publicPair(room.pair, true),
        answers: Object.fromEntries(room.answers),
        reason: '本题结算',
      }
      this.broadcastRoom(room)
      if (room.advanceTimer) clearTimeout(room.advanceTimer)
      room.advanceTimer = setTimeout(() => this.nextClassicQuestion(room), ADVANCE_DELAY_MS)
    } else {
      this.broadcastRoom(room)
    }
  }

  private updateNickname(ws: WebSocket, payload: Record<string, unknown>) {
    const room = this.findRoomFor(ws)
    const client = this.clients.get(ws)
    if (!room || !client) return
    const player = room.players.get(client.playerId)
    if (!player) return
    player.nickname = this.cleanNickname(payload.nickname)
    this.broadcastRoom(room)
  }

  private leave(ws: WebSocket) {
    const client = this.clients.get(ws)
    if (!client) return
    const room = this.rooms.get(client.roomCode)
    this.clients.delete(ws)
    if (!room) return
    room.players.delete(client.playerId)
    room.answers.delete(client.playerId)
    if (room.players.size === 0) {
      if (room.timer) clearTimeout(room.timer)
      if (room.advanceTimer) clearTimeout(room.advanceTimer)
      this.rooms.delete(room.code)
      return
    }
    if (room.hostId === client.playerId) {
      const nextHostId = room.players.keys().next().value
      if (nextHostId) room.hostId = nextHostId
    }
    this.broadcastRoom(room)
  }
}
