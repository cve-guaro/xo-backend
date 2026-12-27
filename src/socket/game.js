// gameSocket.js
const { v4: uuidv4 } = require("uuid");
const jwt = require("jsonwebtoken");
const { pool, getGlobalSetting, redis } = require("../db/index");
const { deductStake } = require("../models/stake");
require('dotenv').config();
const { creditPrize } = require('../models/payments.service')
const { recordFriendship } = require('../services/friendService');
const { getUserActiveGame, registerActiveGameProviders } = require('../services/activeGameService');
const { getUserBanState } = require('../middleware/Auth');
const { checkGameplayFeatureAccess } = require('../middleware/Feature');

// ---- Debug helpers -------------------------------------------------
// Opt-in only. Previously defaulted ON whenever NODE_ENV !== 'production', which floods
// synchronous console.log on the matchmaking hot path if NODE_ENV is unset in prod.
const DEBUG_MATCH = process.env.DEBUG_MATCH === "1";
const shortId = () => uuidv4().slice(0, 8);
const ts = () => new Date().toISOString();
function dbg(ctx, ...args) { if (DEBUG_MATCH) console.log(`[MM ${ts()}] ${ctx}`, ...args); }
function logAlways(ctx, ...args) { console.log(`[MM ${ts()}] ${ctx}`, ...args); }
function emitDebug(socket, event, payload) { try { if (DEBUG_MATCH) socket.emit("debug", { event, payload, ts: ts() }); } catch { } }

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set. Socket authentication cannot work securely.');
  process.exit(1);
}
// Pin the signing algorithm. Tokens are issued with HS256 (string secret); without this,
// a forged token claiming a different alg could bypass verification (alg-confusion).
function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
}


const QUEUE_TTL = 120_000; // 2 minutes
const IN_GAME_TTL_MS = 3600_000; // 60 minutes

const REMATCH_NS = "rematch";
const REMATCH_TTL = 30_000; // 30s to respond (tweak as you like)

const ROOMS_CONFIG = {
  1: {
    name: "Room 1 - Beginner",
    betRange: [10, 15, 25, 50], // Valid bet amounts for this room
    houseCutPercent: 10, // 10% cut
    timerDuration: 30, // 30 seconds per turn
    description: "Small bets - 10-100 ETB - 30s timer"
  },
  2: {
    name: "Room 2 - Intermediate",
    betRange: [100, 250, 500, 1000], // Valid bet amounts for this room
    houseCutPercent: 10, // 10% cut
    timerDuration: 30, // 30 seconds per turn
    description: "Medium bets - 100-500 ETB - 30s timer"
  },
  3: {
    name: "Room 3 - Advanced",
    betRange: [1000, 2500, 5000, 7500, 10000], // Base bet amounts
    houseCutPercent: 10, // 10% cut
    timerDuration: 30, // 30 seconds per turn
    description: "Large bets - 500-1000 ETB - 30s timer"
  }
};

// ---- Helper to determine room based on bet amount ------------------
function determineRoomByBetAmount(betAmount) {
  const amount = Number(betAmount);
  if (amount <= 100) return 1;
  if (amount <= 1000) return 2;
  return 3;
}

// ---- Helper to get timer for a bet amount --------------------------
function getInitialTimerForBetAmount(betAmount) {
  const room = determineRoomByBetAmount(betAmount);
  return room ? ROOMS_CONFIG[room].timerDuration : 30;
}

// ---- Modified calculatePrize function with room-based cuts ---------
function calculatePrize(betAmount) {
  const totalPot = betAmount * 2;

  // Determine which room this bet belongs to
  const betBirr = Number(betAmount);
  const roomNumber = determineRoomByBetAmount(betBirr);

  if (!roomNumber) {
    // Fallback to original tiered logic if room not found
    const HOUSE_FEE_THRESHOLD = Number(process.env.HOUSE_FEE_THRESHOLD || 50);
    const HOUSE_FEE_LOW_PERCENT = Number(process.env.HOUSE_FEE_LOW_PERCENT || 20);
    const HOUSE_FEE_HIGH_PERCENT = Number(process.env.HOUSE_FEE_HIGH_PERCENT || 10);

    let pct = betAmount < HOUSE_FEE_THRESHOLD ? HOUSE_FEE_LOW_PERCENT : HOUSE_FEE_HIGH_PERCENT;
    if (betBirr === 10) {
      pct = 20;
    }
    pct = Math.max(0, Math.min(100, pct));

    const prize = Math.floor(totalPot * (1 - pct / 100));
    return { prize, totalPot, feePercent: pct, room: null };
  }

  // Use room-specific cut
  const roomConfig = ROOMS_CONFIG[roomNumber];
  let pct = roomConfig.houseCutPercent;
  if (betBirr === 10) {
    pct = 20;
  }
  const prize = Math.floor(totalPot * (1 - pct / 100));

  if (DEBUG_MATCH) console.log(`[FINANCE] calculatePrize: room=${roomNumber} bet=${betAmount} pot=${totalPot} pct=${pct} prize=${prize}`);

  return {
    prize,
    totalPot,
    feePercent: pct,
    room: roomNumber,
    roomName: roomConfig.name,
    timerDuration: roomConfig.timerDuration
  };
}

// ---- Modified to get timer duration from room config ---------------
function getInitialTimerForBetAmount(betAmount) {
  const roomNumber = determineRoomByBetAmount(betAmount);
  if (roomNumber && ROOMS_CONFIG[roomNumber]) {
    return ROOMS_CONFIG[roomNumber].timerDuration;
  }

  // Fallback to default
  return 30;
}

// In-memory state
const queueTimers = new Map();        // socket.id -> timeoutId
const activeGames = new Map();        // matchId -> game
const socketSearching = new Map();    // socket.id -> queueKey

registerActiveGameProviders({
  getXOActiveGame: (uid) => {
    for (const [matchId, g] of activeGames.entries()) {
      if (!g || g.finished) continue;
      const xId = g.players?.X !== undefined && g.players?.X !== null ? String(g.players.X) : null;
      const oId = g.players?.O !== undefined && g.players?.O !== null ? String(g.players.O) : null;
      if (xId === uid || oId === uid) {
        return { id: g.id || matchId, status: g.status || "live" };
      }
    }
    return null;
  },
});

// ── IN-MEMORY FALLBACK QUEUE (used when Redis circuit breaker is open) ──────
// Mirrors Redis queue operations so matchmaking works even during Redis outages.
const memoryQueues = new Map();       // queueKey -> Array<entry>

function memQueuePush(queueKey, entry) {
  if (!memoryQueues.has(queueKey)) memoryQueues.set(queueKey, []);
  memoryQueues.get(queueKey).push(entry);
}
function memQueueLen(queueKey) {
  return (memoryQueues.get(queueKey) || []).length;
}
function memQueuePopPair(queueKey) {
  const q = memoryQueues.get(queueKey);
  if (!q || q.length < 2) return null;
  const p1 = q.shift();
  const p2 = q.shift();
  return [p1, p2];
}
function memQueueRemoveUser(queueKey, userId) {
  const q = memoryQueues.get(queueKey);
  if (!q) return;
  const idx = q.findIndex(e => e.userId === userId);
  if (idx !== -1) q.splice(idx, 1);
}
function memQueuePurgeUser(userId) {
  for (const [key, q] of memoryQueues) {
    for (let i = q.length - 1; i >= 0; i--) {
      if (q[i].userId === userId) q.splice(i, 1);
    }
  }
}
function memQueuePutBack(queueKey, entry) {
  if (!memoryQueues.has(queueKey)) memoryQueues.set(queueKey, []);
  memoryQueues.get(queueKey).unshift(entry); // put at front
}
function isRedisUp() {
  // Check if safeRedis proxy indicates Redis is available
  return typeof redis.isAvailable === 'function' ? redis.isAvailable() : true;
}

const BOARD_SIZE = 9;
const INITIAL_BOARD = Array(BOARD_SIZE).fill("_");
const WINNING_COMBINATIONS = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];
const RECONNECT_GRACE = 10_000; // 10 sec
const MM_QUEUES_SET = "mm:queues";

function opposite(s) { return s === "X" ? "O" : "X"; }
// helpers (top of file)
const userRoom = (uid) => `user:${uid}`;

function rememberUserSocket(socket, userId) {
  if (!userId) return;
  const uid = String(userId);
  socket.data = { ...(socket.data || {}), userId: uid };
  addUserSocket(uid, socket);
  try { socket.join(userRoom(uid)); } catch { }
  // Track online users in Redis for admin dashboard
  try { redis.sadd('online_users', uid).catch(() => { }); } catch { }
}

// === REMATCH: light user index (online sockets by userId) ===========
function rematchOfferKey(u1, u2) {
  const a = String(u1), b = String(u2);
  const [x, y] = a < b ? [a, b] : [b, a];
  return `${REMATCH_NS}:offer:${x}:${y}`;
}

function rematchLockKey(u1, u2) {
  const a = String(u1), b = String(u2);
  const [x, y] = a < b ? [a, b] : [b, a];
  return `${REMATCH_NS}:lock:${x}:${y}`;
}
async function clearRematchOffer(u1, u2) {
  await redis.del(rematchOfferKey(u1, u2));
}

const userSockets = new Map(); // userId -> Set<socket.id>
function addUserSocket(userId, socket) {
  if (!userId) return;
  const uid = String(userId);
  if (!userSockets.has(uid)) userSockets.set(uid, new Set());
  userSockets.get(uid).add(socket.id);
}
function removeUserSocket(userId, socketId) {
  if (!userId) return;
  const uid = String(userId);
  const set = userSockets.get(uid);
  if (!set) return;
  set.delete(socketId);
  if (!set.size) userSockets.delete(uid);
}

function isUserOnline(userId) {
  if (!userId) return false;
  const uid = String(userId);
  const set = userSockets.get(uid) || userSockets.get(userId);
  if (set && set.size > 0) {
    if (!globalIo?.sockets?.sockets) return true;
    for (const sid of Array.from(set)) {
      const sock = globalIo.sockets.sockets.get(sid);
      if (sock && !sock.disconnected) return true;
      set.delete(sid);
    }
    if (set.size === 0) userSockets.delete(uid);
  }
  if (globalIo?.sockets?.adapter?.rooms) {
    const room = globalIo.sockets.adapter.rooms.get(userRoom(uid));
    if (room && room.size > 0) return true;
  }
  return false;
}

function findSocketByUser(io, userId) {
  // Fast path: O(user's sockets) via the userSockets index instead of scanning all online sockets.
  const ids = userSockets.get(String(userId)) || userSockets.get(userId);
  if (ids) {
    for (const sid of ids) {
      const s = io.sockets.sockets.get(sid);
      if (s && !s.disconnected) return s;
    }
  }
  // Fallback: index miss (e.g. socket registered without userSockets) — rare.
  for (const s of io.sockets.sockets.values()) {
    if (s?.data?.userId && String(s.data.userId) === String(userId)) return s;
  }
  return null;
}

function resolveActiveSocket(io, userId, socketId) {
  let s = io.sockets.sockets.get(socketId);
  if (!s || s.disconnected) {
    s = findSocketByUser(io, userId);
  }
  return s;
}
function emitToUser(io, userId, event, payload) {
  const roomName = userRoom(userId);
  const uid = String(userId);

  // Repair room membership for this user's *known local sockets only* — O(user's sockets),
  // NOT O(all online sockets). The previous implementation scanned io.sockets.sockets on
  // every emit, which scaled with total concurrency and dominated CPU under load.
  const localIds = userSockets.get(uid) || userSockets.get(userId);
  if (localIds) {
    for (const sid of localIds) {
      const s = io.sockets.sockets.get(sid);
      if (s) { try { s.join(roomName); } catch { } }
    }
  }

  // Single dispatch: with the Redis adapter, this delivers to every socket in the room
  // across all nodes exactly once (no local double-delivery).
  io.to(roomName).emit(event, payload);

  if (DEBUG_MATCH) {
    const room = io.sockets.adapter.rooms.get(roomName);
    dbg("emitToUser", { event, user: uid, localRoomSize: room ? room.size : 0 });
  }
}

// === REMATCH: helpers ===============================================
function pairKey(u1, u2) {
  // stable ordering
  const [a, b] = String(u1) < String(u2) ? [String(u1), String(u2)] : [String(u2), String(u1)];
  return `${REMATCH_NS}:pair:${a}:${b}`;
}

async function getRematchOffer(u1, u2) {
  const key = pairKey(u1, u2);
  const raw = await redis.get(key);
  return raw ? JSON.parse(raw) : null;
}
async function putRematchOffer(u1, u2, offer) {
  const key = pairKey(u1, u2);
  await redis.set(key, JSON.stringify(offer), "PX", REMATCH_TTL);
  return key;
}
async function delRematchOffer(u1, u2) {
  const key = pairKey(u1, u2);
  await redis.del(key);
}
/**
 * Acquire a lock and run `fn`. Returns true if `fn` ran, false otherwise.
 * Guarantees resolve/reject; never hangs.
 */
async function withRematchLock(userA, userB, ttlMs, fn) {
  const key = rematchLockKey(userA, userB);
  const token = uuidv4();

  // 1) Try to acquire
  let setRes;
  try {
    setRes = await redis.set(key, token, "NX", "PX", ttlMs); // ioredis: "OK" or null
  } catch (e) {
    console.error("[LOCK] SET failed", { key, err: e?.message });
    return false;
  }
  if (setRes !== "OK") {
    // Someone else holds the lock
    return false;
  }

  let ran = false;
  try {
    // 2) Run the critical section (ensure we await it!)
    await fn();
    ran = true;
  } catch (e) {
    console.error("[LOCK] fn error", { key, err: e?.message });
  } finally {
    // 3) Release (Lua compare-and-del)
    try {
      const lua = `
        if redis.call('get', KEYS[1]) == ARGV[1] then
          return redis.call('del', KEYS[1])
        else
          return 0
        end`;
      await redis.eval(lua, 1, key, token);
    } catch (e) {
      // If EVAL isn't allowed, we at least let TTL expire.
      console.warn("[LOCK] release failed, will expire by TTL", { key, err: e?.message });
    }
  }

  return ran;
}

// ---------------- DB Tx helper ----------------
async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); const res = await fn(client); await client.query("COMMIT"); return res; }
  catch (e) { try { await client.query("ROLLBACK"); } catch { } throw e; }
  finally { client.release(); }
}

// ── In-Memory Match Lock Fallback (used when Redis is offline or circuit breaker is open) ──
const _memMatchLocks = new Map(); // key -> { token, expiresAt }
function cleanMemMatchLocks() {
  const now = Date.now();
  for (const [k, v] of _memMatchLocks) {
    if (v.expiresAt <= now) _memMatchLocks.delete(k);
  }
}

// ── In-Memory Fallback for Friend Invitations ──────────────────────────────
const _memFriendInvites = new Map(); // pairKey -> { senderId, senderName, targetId, betAmount, gameType, expiresAt }

// ── Robust Redis / In-Memory Double-Matchmaking Reservation Lock ────────────────
async function acquireMatchLocks(userId1, userId2, ttlMs = 10000) {
  const [inGame1, inGame2, active1, active2] = await Promise.all([
    redis.get(`in_game:${userId1}`).catch(() => null),
    redis.get(`in_game:${userId2}`).catch(() => null),
    getUserActiveGame(userId1),
    getUserActiveGame(userId2),
  ]);

  const u1ActiveNonResults =
    (inGame1 && activeGames.has(inGame1)) ||
    (active1.inGame && (active1.gameType === "spin" || active1.gameType === "rps" || activeGames.has(active1.roomId)));
  const u2ActiveNonResults =
    (inGame2 && activeGames.has(inGame2)) ||
    (active2.inGame && (active2.gameType === "spin" || active2.gameType === "rps" || activeGames.has(active2.roomId)));

  if (u1ActiveNonResults || u2ActiveNonResults) {
    return {
      ok: false,
      reason: "IN_GAME",
      details: { userId1: Boolean(u1ActiveNonResults), userId2: Boolean(u2ActiveNonResults) },
    };
  }

  // Only clean up stale XO in_game keys; never delete RPS or Spin keys
  if (inGame1 && !activeGames.has(inGame1) && !String(inGame1).startsWith("rps") && !String(inGame1).startsWith("spin")) {
    await redis.del(`in_game:${userId1}`).catch(() => {});
  }
  if (inGame2 && !activeGames.has(inGame2) && !String(inGame2).startsWith("rps") && !String(inGame2).startsWith("spin")) {
    await redis.del(`in_game:${userId2}`).catch(() => {});
  }

  const token = uuidv4();
  const k1 = `matching:${userId1}`;
  const k2 = `matching:${userId2}`;
  const [firstKey, secondKey] = String(userId1) < String(userId2) ? [k1, k2] : [k2, k1];

  // Try Redis first if Redis is up
  if (isRedisUp()) {
    try {
      const ok1 = await redis.set(firstKey, token, "NX", "PX", ttlMs);
      if (ok1 === "OK") {
        const ok2 = await redis.set(secondKey, token, "NX", "PX", ttlMs);
        if (ok2 === "OK") {
          return {
            ok: true,
            release: async () => {
              await Promise.all([
                redis.del(k1).catch(() => {}),
                redis.del(k2).catch(() => {})
              ]);
            }
          };
        }
        await redis.del(firstKey).catch(() => {});
        return { ok: false, reason: "ALREADY_LOCKING" };
      }
      return { ok: false, reason: "ALREADY_LOCKING" };
    } catch (_) {
      // Redis command failed — fall through to in-memory lock
    }
  }

  // In-memory lock fallback when Redis is offline
  cleanMemMatchLocks();
  const now = Date.now();
  const l1 = _memMatchLocks.get(firstKey);
  const l2 = _memMatchLocks.get(secondKey);
  if ((l1 && l1.expiresAt > now) || (l2 && l2.expiresAt > now)) {
    return { ok: false, reason: "ALREADY_LOCKING" };
  }

  _memMatchLocks.set(firstKey, { token, expiresAt: now + ttlMs });
  _memMatchLocks.set(secondKey, { token, expiresAt: now + ttlMs });

  return {
    ok: true,
    release: async () => {
      if (_memMatchLocks.get(firstKey)?.token === token) _memMatchLocks.delete(firstKey);
      if (_memMatchLocks.get(secondKey)?.token === token) _memMatchLocks.delete(secondKey);
      await Promise.all([
        redis.del(k1).catch(() => {}),
        redis.del(k2).catch(() => {})
      ]).catch(() => {});
    }
  };
}

// ---------------- Queue helpers ----------------
async function removeFromQueue(queueKey, userId) {
  const items = await redis.lrange(queueKey, 0, -1);
  for (const raw of items) {
    try {
      const entry = JSON.parse(raw);
      if (entry.userId === userId) {
        await redis.lrem(queueKey, 1, raw);
        return true;
      }
    } catch { }
  }
  return false;
}

async function startDirectMatch(io, userA, userB, betAmount, isRematch = false) {
  const sA = findSocketByUser(io, userA);
  const sB = findSocketByUser(io, userB);
  if (!sA || !sB) throw new Error(`OPPONENT_OFFLINE:${!sA ? userA : userB}`);

  const lockResult = await acquireMatchLocks(userA, userB);
  if (!lockResult.ok) {
    throw new Error(lockResult.reason === "IN_GAME" ? "ALREADY_IN_GAME" : "BUSY");
  }

  try {
    // Stamp identities & user rooms defensively
    rememberUserSocket(sA, userA);
    rememberUserSocket(sB, userB);

    // Randomize roles
    const X = Math.random() < 0.5 ? userA : userB;
    const O = X === userA ? userB : userA;

    const matchId = uuidv4();
    await lockAndStartMatch(matchId, X, O, betAmount);

    // Map the right socket for each userId (don't rely on old socket.data)
    const sockets = {
      X: String(userA) === String(X) ? sA : sB,
      O: String(userA) === String(O) ? sA : sB,
    };

    // Auto-record friendship from direct invitation match
    recordFriendship(userA, userB, 'invite').catch(() => {});

    // Get room configuration based on bet amount
    const roomNumber = determineRoomByBetAmount(betAmount);
    const initialTimer = roomNumber ? ROOMS_CONFIG[roomNumber].timerDuration : 30;

    const game = {
      id: matchId,
      board: Array(9).fill("_"),
      turn: "X",
      players: { X, O },
      sockets,
      timers: { X: initialTimer, O: initialTimer },
      betAmount,
      room: roomNumber,
      timerInterval: null,
      reconnectTimeout: null,
      startTimeout: null,
      status: "countdown",
      lastMoveTime: Date.now(),
    };
    activeGames.set(matchId, game);

    // Tag and join room for timers / in-game events
    sockets.X.data = { ...(sockets.X.data || {}), matchId, userId: X, symbol: "X" };
    sockets.O.data = { ...(sockets.O.data || {}), matchId, userId: O, symbol: "O" };
    sockets.X.join(matchId);
    sockets.O.join(matchId);

    await redis.set(`in_game:${X}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });
    await redis.set(`in_game:${O}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });

    const usersRes = await pool.query(`SELECT id, username FROM users WHERE id = ANY($1::uuid[])`, [[X, O]]);
    const userMap = {};
    for (const r of usersRes.rows) userMap[r.id] = r.username;
    const nameX = userMap[X] || "Player X";
    const nameO = userMap[O] || "Player O";

    const payloadX = {
      matchId,
      youAre: "X",
      symbol: "X",
      opponentId: O,
      opponentUsername: nameO,
      opponentSymbol: "O",
      players: { X, O },
      betAmount,
      room: roomNumber,
      roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null,
      timerDuration: initialTimer,
      houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null
    };
    const payloadO = {
      matchId,
      youAre: "O",
      symbol: "O",
      opponentId: X,
      opponentUsername: nameX,
      opponentSymbol: "X",
      players: { X, O },
      betAmount,
      room: roomNumber,
      roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null,
      timerDuration: initialTimer,
      houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null
    };

    // ✅ Emit by user room so both sides *definitely* receive it
    emitToUser(io, X, "match_found", payloadX);
    emitToUser(io, O, "match_found", payloadO);

    // 3-second pre-start countdown (0s for instant rematches)
    scheduleGameStart(io, matchId, isRematch ? 0 : PRE_MATCH_DELAY_MS);

    return { matchId, X, O };
  } finally {
    await lockResult.release();
  }
}

async function removeAllOccurrencesFromQueue(queueKey, userId) {
  const items = await redis.lrange(queueKey, 0, -1);
  if (!items?.length) return 0;
  let removed = 0;
  for (const raw of items) {
    try {
      const entry = JSON.parse(raw);
      if (entry.userId === userId) removed += await redis.lrem(queueKey, 0, raw);
    } catch { }
  }
  if (removed && DEBUG_MATCH) dbg(`purge[${queueKey}]`, { userId, removed });
  return removed;
}
async function purgeUserFromAllQueues(userId) {
  memQueuePurgeUser(userId);
  const keys = await redis.smembers(MM_QUEUES_SET).catch(() => []);
  if (keys?.length) {
    await Promise.all(keys.map(async (k) => {
      const removed = await removeAllOccurrencesFromQueue(k, userId);
      const len = await redis.llen(k).catch(() => 0);
      if (len === 0) {
        await redis.srem(MM_QUEUES_SET, k).catch(() => {});
      }
      return removed;
    }));
  }
}
async function lpopN(key, n) {
  if (typeof redis.lpop === "function" && redis.lpop.length >= 2) {
    try { return await redis.lpop(key, n); } catch { }
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const v = await redis.lpop(key);
    if (!v) break;
    out.push(v);
  }
  return out;
}
async function withRedisLock(redisClient, key, ttlMs, fn) {
  const lockId = uuidv4();
  const ok = await redisClient.set(key, lockId, "NX", "PX", ttlMs);
  if (!ok) return false;
  try { await fn(); return true; }
  finally {
    const lua = `
      if redis.call('get', KEYS[1]) == ARGV[1] then
        return redis.call('del', KEYS[1])
      else
        return 0
      end
    `;
    try { await redisClient.eval(lua, 1, key, lockId); } catch { }
  }
}
async function requeuePreservingPlace(queueKey, entry) {
  await redis.rpush(queueKey, JSON.stringify(entry));
}
function startQueueTimeout(socket, queueKey, userId) {
  clearQueueTimeout(socket.id);
  const t = setTimeout(async () => {
    try { await removeFromQueue(queueKey, userId); } catch { }
    socketSearching.delete(socket.id);
    queueTimers.delete(socket.id);
    emitDebug(socket, "queue_timeout", { queueKey, userId, ttl: QUEUE_TTL });
    socket.emit("queue_timeout", { reason: "no_match_found", ttlMs: QUEUE_TTL });
    socket.emit("queue_status", { searching: false });
  }, QUEUE_TTL);
  queueTimers.set(socket.id, t);
}
function clearQueueTimeout(socketId) {
  const t = queueTimers.get(socketId);
  if (t) { clearTimeout(t); queueTimers.delete(socketId); }
}

// ---------------- Wallets & Games ----------------
async function lockAndStartMatch(matchId, playerXId, playerOId, betAmount) {
  // Prevent duplicate concurrent matches for either player
  for (const activeGame of activeGames.values()) {
    if (activeGame.players.X === playerXId || activeGame.players.O === playerXId) {
      throw new Error(`Player X (${playerXId}) is already in an active game`);
    }
    if (activeGame.players.X === playerOId || activeGame.players.O === playerOId) {
      throw new Error(`Player O (${playerOId}) is already in an active game`);
    }
  }

  return tx(async (client) => {
    // Single stake-deduction primitive (src/models/stake.js): locks both wallet
    // rows FOR UPDATE in this transaction, applies the bonus-first deduction and
    // returns each player's bucket split (bonus / withdrawable / locked).
    const stakes = await deductStake(client, { playerXId, playerOId, betAmount });
    const sx = stakes[playerXId] || { bonusUsed: 0, wdUsed: 0, lockedUsed: 0 };
    const so = stakes[playerOId] || { bonusUsed: 0, wdUsed: 0, lockedUsed: 0 };

    await client.query(
      `INSERT INTO games (id, player_x, player_o, bet_amount, status, moves, created_at, bonus_used_x, bonus_used_o, withdrawable_used_x, withdrawable_used_o, locked_used_x, locked_used_o)
       VALUES ($1, $2, $3, $4, 'ongoing', '[]'::jsonb, NOW(), $5, $6, $7, $8, $9, $10)`,
      [matchId, playerXId, playerOId, betAmount,
        sx.bonusUsed,
        so.bonusUsed,
        sx.wdUsed,
        so.wdUsed,
        sx.lockedUsed,
        so.lockedUsed
      ]
    );

    // Auto-record friendship between 1v1 match players
    recordFriendship(playerXId, playerOId, '1v1_match').catch(() => {});

    return { id: matchId, player_x: playerXId, player_o: playerOId, bet_amount: betAmount, status: "ongoing" };
  });
}

async function saveMove(gameId, moveObj) {
  const gameObj = activeGames.get(gameId);
  if (gameObj) {
    if (!gameObj.moves) gameObj.moves = [];
    gameObj.moves.push(moveObj);
  }
  await pool.query(
    `UPDATE games SET moves = COALESCE(moves, '[]'::jsonb) || $1::jsonb WHERE id = $2`,
    [JSON.stringify([moveObj]), gameId]
  ).catch(e => console.error('[SAVE_MOVE_ERR]', e.message));
}

async function finishAndPayout(gameId, status, winnerUserId, prizeAmount) {
  const gameObj = activeGames.get(gameId);
  if (gameObj) {
    if (gameObj.finished) {
      console.warn('[DUP_PAYOUT] Game already finished in memory:', gameId);
      return;
    }
    gameObj.finished = true;
  }

  // Awaited + retried payout. The tx body is idempotent (FOR UPDATE + status check),
  // so replays after a failed attempt are safe. On final failure the game is marked
  // 'payout_failed' for admin attention — the ghost cron must NOT refund these games.
  let winnerUsername = null;
  const runPayoutTx = () => tx(async (client) => {
    // Get game details to determine room and bonus used, with row lock
    const gameRes = await client.query(`SELECT status, bet_amount, player_x, player_o, bonus_used_x, bonus_used_o, withdrawable_used_x, withdrawable_used_o FROM games WHERE id = $1 FOR UPDATE`, [gameId]);
    const game = gameRes.rows[0];
    if (!game) return;
    if (game.status !== 'ongoing') {
      console.warn('[DUP_PAYOUT] Game already completed in DB:', gameId);
      return;
    }

    const finalMovesJson = (gameObj && Array.isArray(gameObj.moves) && gameObj.moves.length > 0) 
      ? JSON.stringify(gameObj.moves) 
      : null;

    if (finalMovesJson) {
      await client.query(
        `UPDATE games SET status = $1, winner = $2, finished_at = NOW(), prize_amount = $4, moves = CASE WHEN jsonb_array_length(COALESCE(moves, '[]'::jsonb)) = 0 THEN $5::jsonb ELSE moves END WHERE id = $3`,
        [status === 'X' || status === 'O' ? 'completed' : status, winnerUserId || null, gameId, winnerUserId ? prizeAmount : 0, finalMovesJson]
      );
    } else {
      await client.query(
        `UPDATE games SET status = $1, winner = $2, finished_at = NOW(), prize_amount = $4 WHERE id = $3`,
        [status === 'X' || status === 'O' ? 'completed' : status, winnerUserId || null, gameId, winnerUserId ? prizeAmount : 0]
      );
    }

    if (winnerUserId) {
      const isX = (winnerUserId === game.player_x);
      const bonusUsed = isX ? Number(game.bonus_used_x || 0) : Number(game.bonus_used_o || 0);

      const prizeWithdrawable = Math.max(0, Number(prizeAmount) - bonusUsed);

      // Direct wallet update — MUST succeed before ledger
      // ✅ Victory payout flow: Add prize amount to available_balance, return bonusUsed to bonus_balance, and add remainder to withdrawable_balance
      await client.query(`
        UPDATE wallets 
        SET available_balance = available_balance + $1,
            bonus_balance = bonus_balance + $2,
            withdrawable_balance = withdrawable_balance + $3,
            updated_at = NOW()
        WHERE user_id = $4
      `, [prizeAmount, bonusUsed, prizeWithdrawable, winnerUserId]);

      // Fetch winner username; the global win event is emitted only AFTER commit
      const userRes = await client.query(`SELECT username FROM users WHERE id = $1`, [winnerUserId]);
      winnerUsername = userRes.rows[0]?.username || 'User';


      // NOTE: Victory/loss notifications removed — already tracked by History page.
      // Only refund, leaderboard, admin messages, and system updates should appear in notifications.

      // Ledger record — non-critical; do NOT let this roll back the wallet credit! Use pool.query so it's a separate transaction.
      await pool.query(`
        INSERT INTO payment_transactions (id, user_id, type, status, amount, bank, tx_ref, provider_payload)
        VALUES (gen_random_uuid(), $1, 'deposit', 'success', $2, 'PRIZE', $3, $4::jsonb)
      `, [winnerUserId, prizeAmount, 'game-' + gameId + '-' + Date.now(), JSON.stringify({ gameId })]
      ).catch(err => console.error('[finishAndPayout] ledger insert failed (non-fatal):', err));

      // Track tier wins for the winner
      const betBirr = game ? Math.round(Number(game.bet_amount)) : 0;
      const roomNumber = determineRoomByBetAmount(betBirr) || 1;

      // Increment the total room wins and specific tier wins to enforce caps
      const roomCol = roomNumber === 1 ? 'room_1_wins' : (roomNumber === 2 ? 'room_2_wins' : 'room_3_wins');
      
      let tierCol = null;
      if (betBirr === 10) tierCol = 'r1_10_wins';
      else if (betBirr === 15) tierCol = 'r1_15_wins';
      else if (betBirr === 25) tierCol = 'r1_25_wins';
      else if (betBirr === 50) tierCol = 'r1_50_wins';
      else if (betBirr === 99) tierCol = 'r1_99_wins';
      else if (betBirr === 100) tierCol = 'r2_100_wins';
      else if (betBirr === 1000) tierCol = 'r3_1000_wins';

      let tierUpdateSql = '';
      if (tierCol) {
        tierUpdateSql = `, ${tierCol} = COALESCE(${tierCol}, 0) + 1`;
      }

      await client.query(
        `UPDATE users SET ${roomCol} = COALESCE(${roomCol}, 0) + 1${tierUpdateSql} WHERE id = $1`,
        [winnerUserId]
      ).catch(err => console.error('[game] wins increment error:', err));

      console.log(`[ACHIEVEMENT] Win recorded: User=${winnerUserId} Bet=${game.bet_amount} Birr=${betBirr} Room=${roomNumber}`);

        // Determine the rangeKey for winner and loser
        // We read it from the in-memory activeGames map first, with a fallback
        const loserUserId = (winnerUserId === game.player_x) ? game.player_o : game.player_x;
        const activeGameObj = activeGames.get(gameId);
        const rangeKeyWinner = activeGameObj 
          ? (winnerUserId === activeGameObj.players.X ? activeGameObj.rangeX : activeGameObj.rangeO)
          : null;
        const rangeKeyLoser = activeGameObj 
          ? (loserUserId === activeGameObj.players.X ? activeGameObj.rangeX : activeGameObj.rangeO)
          : null;

        // Fallback guess if activeGameObj is gone
        const guessedRangeKey = betBirr <= 25 ? "10-25" : (betBirr <= 50 ? "25-50" : "50-100");
        const finalWinnerRangeKey = rangeKeyWinner || guessedRangeKey;
        const finalLoserRangeKey = rangeKeyLoser || guessedRangeKey;

        // ── 3-Consecutive-Win Cooldown Tracking ──
        // Increment winner's consecutive win count for this specific range (expires in 30 min)
        const consWinKey = `cooldown:wins:${winnerUserId}:${finalWinnerRangeKey}`;
        const newWinCount = await redis.incr(consWinKey).catch(() => 0);
        await redis.expire(consWinKey, 1800).catch(() => { }); // 30 min expiry

        if (newWinCount >= 3) {
          // Activate 3-minute shadow ban cooldown for this range
          await redis.set(`cooldown:active:${winnerUserId}:${finalWinnerRangeKey}`, '1', 'EX', 180).catch(() => { });
          // Reset counter
          await redis.del(consWinKey).catch(() => { });
          console.log(`[COOLDOWN] User ${winnerUserId} hit 3 consecutive wins in range ${finalWinnerRangeKey} → 3min shadow ban activated`);
        }

        // Reset loser's consecutive win counter for their range
        const loserConsKey = `cooldown:wins:${loserUserId}:${finalLoserRangeKey}`;
        await redis.del(loserConsKey).catch(() => { });
    } else {
      // Option A: Refund both players — restoring the EXACT buckets the stake
      // came from (bonus → bonus_balance, withdrawable money → withdrawable,
      // deposit-only "locked" money stays available-only). Crediting the full
      // real stake to withdrawable would bypass the AML 1x rollover rule.
      const betCents = Number(game.bet_amount || 0);

      // Refund Player X
      if (game.player_x) {
        const bonusX = Number(game.bonus_used_x || 0);
        const wdUsedX = Number(game.withdrawable_used_x || 0);
        await client.query(`
          UPDATE wallets
          SET available_balance = available_balance + $1,
              bonus_balance = bonus_balance + $2,
              withdrawable_balance = withdrawable_balance + $3,
              updated_at = NOW()
          WHERE user_id = $4
        `, [betCents, bonusX, wdUsedX, game.player_x]);

        await pool.query(`
          INSERT INTO payment_transactions (id, user_id, type, status, amount, bank, tx_ref, provider_payload)
          VALUES (gen_random_uuid(), $1, 'deposit', 'success', $2, 'PRIZE', $3, $4::jsonb)
        `, [game.player_x, betCents, 'refund-x-' + gameId + '-' + Date.now(), JSON.stringify({ gameId, reason: 'stale_game_refund' })]
        ).catch(err => console.error('[finishAndPayout] X refund ledger failed:', err));
      }

      // Refund Player O
      if (game.player_o) {
        const bonusO = Number(game.bonus_used_o || 0);
        const wdUsedO = Number(game.withdrawable_used_o || 0);
        await client.query(`
          UPDATE wallets
          SET available_balance = available_balance + $1,
              bonus_balance = bonus_balance + $2,
              withdrawable_balance = withdrawable_balance + $3,
              updated_at = NOW()
          WHERE user_id = $4
        `, [betCents, bonusO, wdUsedO, game.player_o]);

        await pool.query(`
          INSERT INTO payment_transactions (id, user_id, type, status, amount, bank, tx_ref, provider_payload)
          VALUES (gen_random_uuid(), $1, 'deposit', 'success', $2, 'PRIZE', $3, $4::jsonb)
        `, [game.player_o, betCents, 'refund-o-' + gameId + '-' + Date.now(), JSON.stringify({ gameId, reason: 'stale_game_refund' })]
        ).catch(err => console.error('[finishAndPayout] O refund ledger failed:', err));
      }
    }
  });

  const MAX_ATTEMPTS = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await runPayoutTx();

      // Global win event only after a successful commit
      if (winnerUsername && globalIo) {
        globalIo.emit("global_win", { username: winnerUsername, amount: prizeAmount, timestamp: Date.now() });
      }
      return;
    } catch (err) {
      lastErr = err;
      console.error(`[finishAndPayout] payout attempt ${attempt}/${MAX_ATTEMPTS} failed for game ${gameId}:`, err.message);
      await new Promise(r => setTimeout(r, 200 * attempt));
    }
  }

  console.error(`[finishAndPayout] ALL ${MAX_ATTEMPTS} attempts failed for game ${gameId} — marking payout_failed`);
  try {
    await pool.query(`UPDATE games SET status = 'payout_failed', finished_at = NOW() WHERE id = $1 AND status = 'ongoing'`, [gameId]);
    await pool.query(
      `INSERT INTO system_alerts (event_type, details, severity) VALUES ($1, $2::jsonb, 'critical')`,
      ['PAYOUT_FAILED', JSON.stringify({ gameId, status, winnerUserId, prizeAmount, error: lastErr ? String(lastErr.message) : 'unknown' })]
    );
    // Push notification to the operator channel (Telegram when configured; logs otherwise)
    const { sendAdminAlert } = require('../utils/adminAlert');
    sendAdminAlert('PAYOUT_FAILED', `Game ${gameId}: payout failed 3x — stakes locked, admin action required (pay winner from /admin/games/payout-failed)`, { gameId, status, winnerUserId, prizeAmount });
  } catch (markErr) {
    console.error(`[finishAndPayout] failed to mark game ${gameId} as payout_failed:`, markErr.message);
  }
}

// ---------------- Game helpers ----------------
function isValidMove(game, index, symbol) {
  return (
    game.status === "live" && // only allow after countdown is done
    index >= 0 &&
    index < BOARD_SIZE &&
    game.board[index] === "_" &&
    game.turn === symbol
  );
}
function checkWin(board, symbol) {
  return WINNING_COMBINATIONS.some(([a, b, c]) => board[a] === symbol && board[b] === symbol && board[c] === symbol);
}
function checkDraw(board) { return board.every(cell => cell !== "_"); }

function cleanupGame(matchId) {
  const game = activeGames.get(matchId);
  if (!game) return;
  if (game.timerInterval) clearInterval(game.timerInterval);
  if (game.reconnectTimeout) clearTimeout(game.reconnectTimeout);
  if (game.startTimeout) clearTimeout(game.startTimeout); // clear pending start
  const { X, O } = game.players || {};
  // DO NOT delete in_game here, wait for leave_room so they appear "in_game" while on results screen
  activeGames.delete(matchId);
  dbg("cleanupGame", { matchId });
}

async function sweepStuckGames(io) {
  const now = Date.now();
  for (const [matchId, game] of activeGames.entries()) {
    // 1. Clean up countdowns that never started
    if (game.status === "countdown" && now - game.lastMoveTime > 30000) {
      console.log(`[SWEEP] Game ${matchId} stuck in countdown for >30s. Cleaning up.`);
      if (game.players && game.players.X) redis.del(`in_game:${game.players.X}`).catch(() => {});
      if (game.players && game.players.O) redis.del(`in_game:${game.players.O}`).catch(() => {});
      cleanupGame(matchId);
      continue;
    }
    
    // 2. Clean up live games that are stuck (no moves for more than 5 minutes)
    if (game.status === "live" && now - game.lastMoveTime > 5 * 60 * 1000) {
      console.warn(`[SWEEP] Game ${matchId} stuck with no moves for >5 minutes. Refunding both players (Option A).`);
      
      // Notify client-side
      io.to(matchId).emit("game_stuck_cleanup", { message: "Game was terminated due to connection inactivity. Funds have been refunded." });
      
      // Delete Redis locks
      if (game.players && game.players.X) redis.del(`in_game:${game.players.X}`).catch(() => {});
      if (game.players && game.players.O) redis.del(`in_game:${game.players.O}`).catch(() => {});
      
      // Process refunds (Option A)
      try {
        await finishAndPayout(matchId, "refund", null, 0);
      } catch (err) {
        console.error(`[SWEEP] Failed to refund match ${matchId}:`, err.message);
      }
      
      cleanupGame(matchId);
    }
  }
}

async function cancelCountdownAndRefund(io, matchId, reason = "countdown_disconnect") {
  const g = activeGames.get(matchId);
  if (!g || g.finished || g.status !== "countdown") return false;

  if (g.players?.X) redis.del(`in_game:${g.players.X}`).catch(() => {});
  if (g.players?.O) redis.del(`in_game:${g.players.O}`).catch(() => {});

  try {
    await finishAndPayout(matchId, "refund", null, 0);
  } catch (err) {
    console.error(`[MM] Countdown disconnect refund failed for match ${matchId}:`, err.message);
  }

  io.to(matchId).emit("error", {
    code: "GAME_EXPIRED",
    message: "Game expired or refunded due to player disconnect.",
  });
  io.to(matchId).emit("game_stuck_cleanup", {
    matchId,
    reason,
    message: "Game was cancelled due to player disconnect before start. Funds have been refunded.",
  });

  cleanupGame(matchId);
  return true;
}

// schedule actual game start after PRE_MATCH_DELAY_MS
function scheduleGameStart(io, matchId, delayMs = PRE_MATCH_DELAY_MS) {
  const game = activeGames.get(matchId);
  if (!game) return;

  // broadcast a start-soon notification
  io.to(matchId).emit("match_starting", {
    matchId,
    startingInMs: delayMs,
  });

  if (game.startTimeout) clearTimeout(game.startTimeout);
  game.startTimeout = setTimeout(async () => {
    const g = activeGames.get(matchId);
    if (!g || g.finished || g.status !== "countdown") return;

    // Cancel and refund both if either player disconnected during the 3s countdown
    const sX = g.sockets.X;
    const sO = g.sockets.O;
    if (!sX || !sO || sX.disconnected || sO.disconnected) {
      logAlways(`[MM] Countdown Disconnect Refund matchId=${matchId}: X disconnected? ${!sX || sX.disconnected}, O disconnected? ${!sO || sO.disconnected}`);
      await cancelCountdownAndRefund(io, matchId, "countdown_disconnect");
      return;
    }

    g.status = "live"; // allow moves now
    io.to(matchId).emit("match_started", {
      matchId,
      board: g.board,
      turn: g.turn,
      timers: g.timers,
    });
    startTimer(io, matchId);
  }, PRE_MATCH_DELAY_MS);
}

function startTimer(io, matchId) {
  const game = activeGames.get(matchId);
  if (!game) return;

  // Refresh Redis in_game locks (60-min TTL). startTimer runs on every move/round, so
  // throttle to at most once per 60s per game — the TTL is far longer than any refresh gap.
  const now = Date.now();
  if (!game._lastLockRefresh || now - game._lastLockRefresh > 60_000) {
    game._lastLockRefresh = now;
    if (game.players && game.players.X) redis.expire(`in_game:${game.players.X}`, 3600).catch(() => {});
    if (game.players && game.players.O) redis.expire(`in_game:${game.players.O}`, 3600).catch(() => {});
  }

  if (game.timerInterval) clearInterval(game.timerInterval);
  game.timerInterval = setInterval(async () => {
    const g = activeGames.get(matchId);
    if (!g) return clearInterval(game.timerInterval);
    g.timers[g.turn]--;
    io.to(matchId).emit("timer_update", { timers: g.timers });
    if (g.timers[g.turn] <= 0) {
      clearInterval(g.timerInterval);
      const loserSymbol = g.turn;
      const winnerSymbol = (loserSymbol === "X" ? "O" : "X");
      const winnerId = g.players[winnerSymbol];

      const { prize } = calculatePrize(g.betAmount); // use room-specific cut
      const prizeBirr = Number(prize); // TRANSLATOR: Send Birr

      if (winnerId) {
        await finishAndPayout(matchId, winnerSymbol, winnerId, prize);
        io.to(matchId).emit("game_won", { winnerSymbol, winnerId, reason: "win", prizeAmount: prizeBirr });
      }
      cleanupGame(matchId);
    }
  }, 1000);
}

// ---- NEW: Pre-match delay before game starts -----------------------
const PRE_MATCH_DELAY_MS = 3000; // 3 seconds

async function isShadowBanned(userId, betMin, betMax) {
  const rangeKey = `${betMin}-${betMax}`;
  const banned = await redis.get(`cooldown:active:${userId}:${rangeKey}`).catch(() => null);
  return !!banned;
}

// ---------------- Socket wiring ----------------
let globalIo = null;

function setupGameSocket(io) {
  globalIo = io;

  // Background interval for cleaning up stuck/stale games (runs every 60 seconds)
  setInterval(async () => {
    try {
      await sweepStuckGames(io);
    } catch (err) {
      console.error("[SWEEP] Stuck games sweep error:", err);
    }
  }, 60000);

  // Safety-net queue scanner: check stranded pairs infrequently (every 3 minutes / 180 seconds)
  // Primary matching is event-driven when players join. This scanner only runs as an edge-case safety net.
  setInterval(async () => {
    try {
      const queueKeys = await redis.smembers(MM_QUEUES_SET).catch(() => []);
      if (!queueKeys?.length) return;

      for (const queueKey of queueKeys) {
        const len = await redis.llen(queueKey).catch(() => 0);
        if (len === 0) {
          await redis.srem(MM_QUEUES_SET, queueKey).catch(() => {});
          continue;
        }
        if (len < 2) continue;

        // Extract bet amount from queue key (e.g., "queue:15" -> 15)
        const betAmount = Number(queueKey.split(':')[1]);
        if (!Number.isFinite(betAmount) || betAmount <= 0) continue;

        const roomNumber = determineRoomByBetAmount(betAmount);
        const timerDuration = roomNumber ? ROOMS_CONFIG[roomNumber].timerDuration : 30;

        const locked = await withRedisLock(redis, `lock:matcher:${betAmount}`, 2000, async () => {
          while ((await redis.llen(queueKey)) >= 2) {
            let popped = await lpopN(queueKey, 2);
            if (!Array.isArray(popped)) popped = [popped].filter(Boolean);
            if (popped.length < 2) {
              if (popped.length === 1) await redis.lpush(queueKey, popped[0]);
              break;
            }

            let p1, p2;
            try { p1 = JSON.parse(popped[0]); p2 = JSON.parse(popped[1]); } catch { continue; }
            if (!p1?.userId || !p2?.userId) continue;

            // Skip stale entries
            const now = Date.now();
            if (now - p1.joinedAt > QUEUE_TTL) continue;
            if (now - p2.joinedAt > QUEUE_TTL) { await redis.lpush(queueKey, JSON.stringify(p1)); continue; }

            if (p1.userId === p2.userId) {
              await redis.lpush(queueKey, JSON.stringify(p2));
              const nextRaw = await redis.lpop(queueKey);
              if (!nextRaw) { await redis.lpush(queueKey, JSON.stringify(p1)); break; }
              p2 = JSON.parse(nextRaw);
            }

            let s1 = resolveActiveSocket(io, p1.userId, p1.socketId);
            let s2 = resolveActiveSocket(io, p2.userId, p2.socketId);
            if (!s1 || !s2) {
              if (s1) { p1.socketId = s1.id; await redis.lpush(queueKey, JSON.stringify(p1)); }
              if (s2) { p2.socketId = s2.id; await redis.lpush(queueKey, JSON.stringify(p2)); }
              continue;
            }
            p1.socketId = s1.id;
            p2.socketId = s2.id;

            const p1Banned = await isShadowBanned(p1.userId, p1.betMin, p1.betMax);
            const p2Banned = await isShadowBanned(p2.userId, p2.betMin, p2.betMax);
            if (p1Banned || p2Banned) {
              if (p1Banned && p2Banned) { await redis.rpush(queueKey, JSON.stringify(p1)); await redis.rpush(queueKey, JSON.stringify(p2)); }
              else if (p1Banned) { await redis.lpush(queueKey, JSON.stringify(p2)); await redis.rpush(queueKey, JSON.stringify(p1)); }
              else { await redis.lpush(queueKey, JSON.stringify(p1)); await redis.rpush(queueKey, JSON.stringify(p2)); }
              continue;
            }

            const lockResult = await acquireMatchLocks(p1.userId, p2.userId);
            if (!lockResult.ok) {
              if (lockResult.reason === "IN_GAME") {
                if (!lockResult.details.userId1) await redis.lpush(queueKey, JSON.stringify(p1));
                if (!lockResult.details.userId2) await redis.lpush(queueKey, JSON.stringify(p2));
              } else {
                await redis.lpush(queueKey, JSON.stringify(p1));
                await redis.lpush(queueKey, JSON.stringify(p2));
              }
              continue;
            }

            const matchId = uuidv4();
            try {
              await lockAndStartMatch(matchId, p1.userId, p2.userId, betAmount);
            } catch (e) {
              await lockResult.release();
              let p1Bal = 0, p2Bal = 0;
              try {
                const balRes = await pool.query(`SELECT user_id, (available_balance + COALESCE(bonus_balance, 0)) as balance FROM wallets WHERE user_id = ANY($1::uuid[])`, [[p1.userId, p2.userId]]);
                for (const row of balRes.rows) { if (row.user_id === p1.userId) p1Bal = Number(row.balance); if (row.user_id === p2.userId) p2Bal = Number(row.balance); }
              } catch {}
              if (p1Bal < betAmount) { s1.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." }); } else { await redis.lpush(queueKey, JSON.stringify(p1)); }
              if (p2Bal < betAmount) { s2.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." }); } else { await redis.lpush(queueKey, JSON.stringify(p2)); }
              continue;
            }

            await lockResult.release();
            await Promise.all([purgeUserFromAllQueues(p1.userId), purgeUserFromAllQueues(p2.userId)]);

            const players = { X: p1.userId, O: p2.userId };
            const sockets = { X: s1, O: s2 };
            const initialTimer = timerDuration;

            const game = {
              id: matchId, board: Array(9).fill("_"), turn: "X", players, sockets,
              timers: { X: initialTimer, O: initialTimer }, betAmount,
              room: roomNumber, rangeX: `${p1.betMin}-${p1.betMax}`, rangeO: `${p2.betMin}-${p2.betMax}`,
              timerInterval: null, reconnectTimeout: null, startTimeout: null, status: "countdown", round: 1,
            };
            activeGames.set(matchId, game);

            if (sockets.X) sockets.X.data = { matchId, userId: players.X, symbol: "X" };
            if (sockets.O) sockets.O.data = { matchId, userId: players.O, symbol: "O" };
            io.in(userRoom(players.X)).socketsJoin(matchId);
            io.in(userRoom(players.O)).socketsJoin(matchId);
            socketSearching.delete(p1.socketId);
            socketSearching.delete(p2.socketId);
            clearQueueTimeout(p1.socketId);
            clearQueueTimeout(p2.socketId);
            sockets.X.emit("queue_status", { searching: false });
            sockets.O.emit("queue_status", { searching: false });

            await redis.set(`in_game:${players.X}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });
            await redis.set(`in_game:${players.O}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });

            const nameRes = await pool.query(`SELECT id, COALESCE(display_name, username, number::text) AS display_name FROM users WHERE id = ANY($1::uuid[])`, [[players.X, players.O]]).catch(() => ({ rows: [] }));
            const nameMap = new Map(nameRes.rows.map(r => [String(r.id), r.display_name]));
            const nameX = nameMap.get(String(players.X)) || p1.username || players.X.slice(0, 8);
            const nameO = nameMap.get(String(players.O)) || p2.username || players.O.slice(0, 8);

            const payloadX = { matchId, youAre: "X", symbol: "X", opponentId: players.O, opponentUsername: nameO, opponentSymbol: "O", players, betAmount: Number(betAmount), room: roomNumber, roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null, timerDuration: initialTimer, houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null };
            const payloadO = { matchId, youAre: "O", symbol: "O", opponentId: players.X, opponentUsername: nameX, opponentSymbol: "X", players, betAmount: Number(betAmount), room: roomNumber, roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null, timerDuration: initialTimer, houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null };

            logAlways(`BG SCANNER MATCHED`, { matchId, X: players.X, O: players.O, bet: betAmount, queue: queueKey });
            emitToUser(io, players.X, "match_found", payloadX);
            emitToUser(io, players.O, "match_found", payloadO);
            scheduleGameStart(io, matchId);
          }
        });
      }
    } catch (err) {
      // Silent — background scanner should not crash the server
    }
  }, 180000);

  // ── IN-MEMORY FALLBACK QUEUE SCANNER (runs every 3 seconds) ─────────────────
  // When Redis is rate-limited, the Redis-based scanner finds nothing because
  // lpush/lrange return fallback values. This scanner checks the in-memory queues
  // and creates matches using the same logic.
  setInterval(async () => {
    try {
      for (const [queueKey, queue] of memoryQueues) {
        if (queue.length < 2) continue;

        const betAmount = Number(queueKey.split(':')[1]);
        if (!Number.isFinite(betAmount) || betAmount <= 0) continue;

        const roomNumber = determineRoomByBetAmount(betAmount);
        const timerDuration = roomNumber ? ROOMS_CONFIG[roomNumber].timerDuration : 30;

        // Try to match pairs from the memory queue
        while (memQueueLen(queueKey) >= 2) {
          const pair = memQueuePopPair(queueKey);
          if (!pair) break;

          let [p1, p2] = pair;
          const now = Date.now();

          // Skip stale entries
          if (now - p1.joinedAt > QUEUE_TTL) continue;
          if (now - p2.joinedAt > QUEUE_TTL) { memQueuePutBack(queueKey, p1); continue; }

          // Skip same user
          if (p1.userId === p2.userId) {
            memQueuePutBack(queueKey, p2);
            continue;
          }

          // Validate sockets
          let s1 = resolveActiveSocket(io, p1.userId, p1.socketId);
          let s2 = resolveActiveSocket(io, p2.userId, p2.socketId);
          if (!s1 || !s2) {
            if (s1) { p1.socketId = s1.id; memQueuePutBack(queueKey, p1); }
            if (s2) { p2.socketId = s2.id; memQueuePutBack(queueKey, p2); }
            continue;
          }
          p1.socketId = s1.id;
          p2.socketId = s2.id;

          // Try to start the match
          const matchId = uuidv4();
          try {
            await lockAndStartMatch(matchId, p1.userId, p2.userId, betAmount);
          } catch (e) {
            // Check balances and re-queue eligible players
            let p1Bal = 0, p2Bal = 0;
            try {
              const balRes = await pool.query(`SELECT user_id, (available_balance + COALESCE(bonus_balance, 0)) as balance FROM wallets WHERE user_id = ANY($1::uuid[])`, [[p1.userId, p2.userId]]);
              for (const row of balRes.rows) { if (row.user_id === p1.userId) p1Bal = Number(row.balance); if (row.user_id === p2.userId) p2Bal = Number(row.balance); }
            } catch {}
            if (p1Bal < betAmount) { s1.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." }); } else { memQueuePutBack(queueKey, p1); }
            if (p2Bal < betAmount) { s2.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." }); } else { memQueuePutBack(queueKey, p2); }
            continue;
          }

          // Match successful — clean up both queues
          memQueuePurgeUser(p1.userId);
          memQueuePurgeUser(p2.userId);
          purgeUserFromAllQueues(p1.userId).catch(() => {});
          purgeUserFromAllQueues(p2.userId).catch(() => {});

          const players = { X: p1.userId, O: p2.userId };
          const sockets = { X: s1, O: s2 };
          const initialTimer = timerDuration;

          const game = {
            id: matchId, board: Array(9).fill("_"), turn: "X", players, sockets,
            timers: { X: initialTimer, O: initialTimer }, betAmount,
            room: roomNumber, rangeX: `${p1.betMin}-${p1.betMax}`, rangeO: `${p2.betMin}-${p2.betMax}`,
            timerInterval: null, reconnectTimeout: null, startTimeout: null, status: "countdown", round: 1,
          };
          activeGames.set(matchId, game);

          if (sockets.X) sockets.X.data = { matchId, userId: players.X, symbol: "X" };
          if (sockets.O) sockets.O.data = { matchId, userId: players.O, symbol: "O" };
          io.in(userRoom(players.X)).socketsJoin(matchId);
          io.in(userRoom(players.O)).socketsJoin(matchId);
          socketSearching.delete(p1.socketId);
          socketSearching.delete(p2.socketId);
          clearQueueTimeout(p1.socketId);
          clearQueueTimeout(p2.socketId);
          sockets.X.emit("queue_status", { searching: false });
          sockets.O.emit("queue_status", { searching: false });

          await redis.set(`in_game:${players.X}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });
          await redis.set(`in_game:${players.O}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });

          const nameRes = await pool.query(`SELECT id, COALESCE(display_name, username, number::text) AS display_name FROM users WHERE id = ANY($1::uuid[])`, [[players.X, players.O]]).catch(() => ({ rows: [] }));
          const nameMap = new Map(nameRes.rows.map(r => [String(r.id), r.display_name]));
          const nameX = nameMap.get(String(players.X)) || p1.username || players.X.slice(0, 8);
          const nameO = nameMap.get(String(players.O)) || p2.username || players.O.slice(0, 8);

          const payloadX = { matchId, youAre: "X", symbol: "X", opponentId: players.O, opponentUsername: nameO, opponentSymbol: "O", players, betAmount: Number(betAmount), room: roomNumber, roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null, timerDuration: initialTimer, houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null };
          const payloadO = { matchId, youAre: "O", symbol: "O", opponentId: players.X, opponentUsername: nameX, opponentSymbol: "X", players, betAmount: Number(betAmount), room: roomNumber, roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null, timerDuration: initialTimer, houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null };

          logAlways(`MEM SCANNER MATCHED`, { matchId, X: players.X, O: players.O, bet: betAmount, queue: queueKey });
          emitToUser(io, players.X, "match_found", payloadX);
          emitToUser(io, players.O, "match_found", payloadO);
          scheduleGameStart(io, matchId);
        }
      }
    } catch (err) {
      // Silent — memory scanner should not crash the server
    }
  }, 3000);

  // Background interval for simulated/fake wins ticker (disabled per user directive: real wins only)
  /*
  setInterval(async () => {
    try {
      const enabled = await getGlobalSetting('fake_ticker_enabled', false);
      if (!enabled || enabled === 'false') return;

      const fakeRes = await pool.query("SELECT username, amount FROM fake_ticker_entries WHERE active = true ORDER BY RANDOM() LIMIT 1");
      if (fakeRes.rows.length === 0) return;

      const { username, amount } = fakeRes.rows[0];
      io.emit("global_win", { username, amount });
      console.log(`[FAKE TICKER] Broadcasted simulated win: ${username} won ${amount} Birr`);
    } catch (err) {
      console.error("[FAKE TICKER] background broadcast error:", err);
    }
  }, 5000);
  */

  io.on("connection", (socket) => {
    // === REMATCH: record socket presence once we learn userId =========
    function rememberUser(userId) {
      try {
        socket.data = socket.data || {};
        socket.data.userId = userId;
        addUserSocket(userId, socket);
      } catch { }
    }

    // === AUTO-REGISTER: Join user's personal room on connect =========
    // This ensures emitToUser() works even before find_match/friend_invite
    // Critical for: rematch_offer, friend_invite_received arriving on home page
    try {
      const tkn = socket.handshake.auth?.token || socket.handshake.query?.token;
      if (tkn) {
        const decoded = verifyToken(tkn);
        const uid = decoded?.sub || decoded?.id || decoded?.userId;
        if (uid) {
          const uidStr = String(uid);
          rememberUser(uidStr);
          rememberUserSocket(socket, uidStr);
          if (DEBUG_MATCH) console.log(`[CONNECT] User ${uidStr} auto-registered on socket connect`);
        }
      }
    } catch (e) {
      // Token invalid/expired — user just isn't auto-registered, no harm
    }

    // Allow client to authenticate or update token after initial connect
    socket.on("authenticate", ({ token }, ack) => {
      try {
        if (!token) return ack?.({ ok: false, error: "MISSING_TOKEN" });
        const decoded = verifyToken(token);
        const uid = decoded?.sub || decoded?.id || decoded?.userId;
        if (uid) {
          const uidStr = String(uid);
          rememberUser(uidStr);
          rememberUserSocket(socket, uidStr);
          return ack?.({ ok: true, userId: uidStr });
        }
        return ack?.({ ok: false, error: "INVALID_TOKEN_PAYLOAD" });
      } catch (err) {
        return ack?.({ ok: false, error: "AUTH_FAILED" });
      }
    });

      socket.on("find_match", async ({ token, betAmount, betMin, betMax }, ack) => {
      const rid = shortId();
      let userId = null;

      // Railway proxy may strip extraHeaders on WS upgrade — check auth.platform as fallback
      const platform = (
        socket.handshake.headers['x-platform'] ||
        socket.handshake.auth?.platform ||
        socket.handshake.query?.platform ||
        ''
      ).toLowerCase();
      const isWeb = platform === 'web';

      // Backward compatibility fallback for range parameters
      const safeBetMin = Number(betMin !== undefined ? betMin : betAmount);
      const safeBetMax = Number(betMax !== undefined ? betMax : betAmount);

      console.log("find_match called with hasToken:", Boolean(token), "betMin:", safeBetMin, "betMax:", safeBetMax, "platform:", platform);
      logAlways(`ENTER find_match rid=${rid} sid=${socket.id} min=${safeBetMin} max=${safeBetMax} platform=${platform}`);
      try {
        const decoded = verifyToken(token);
        userId = decoded.sub || decoded.id;
        if (DEBUG_MATCH) console.log(`[MM] Token verified for user: ${userId}`);
        await purgeUserFromAllQueues(userId);

        // --- STRICT PAYLOAD SANITIZATION (Security Pen Test Patch) ---
        if (!Number.isFinite(safeBetMin) || safeBetMin <= 0 || !Number.isFinite(safeBetMax) || safeBetMax < safeBetMin) {
          console.warn(`[SECURITY WARN] Malicious bet payload detected from user ${userId}:`, { betMin, betMax, betAmount });
          if (typeof ack === "function") ack({ ok: true, data: { state: "INVALID_BET_AMOUNT" } });
          socket.emit("error", { code: "INVALID_BET_AMOUNT", message: "Invalid payload format." });
          return;
        }

        rememberUser(userId);
        rememberUserSocket(socket, userId); // track user online
        const username = decoded.username || "";

        // Ban check before entering matchmaking
        const banState = await getUserBanState(userId);
        if (banState.banned) {
          if (typeof ack === "function") ack({ ok: false, error: "ACCOUNT_BANNED", ban_type: banState.ban_type, banned_until: banState.banned_until });
          socket.emit("error", { code: "ACCOUNT_BANNED", message: "Your account is banned from playing games." });
          return;
        }

        // Maintenance / matchmaking feature lock check (admins & maintenance bypass)
        const mmAccess = await checkGameplayFeatureAccess(userId, 'feature_matchmaking', decoded.role);
        if (!mmAccess.allowed) {
          if (typeof ack === "function") ack({ ok: false, error: mmAccess.code, message: mmAccess.message });
          socket.emit("error", { code: mmAccess.code, message: mmAccess.message });
          return;
        }

        // Determine starting search amount (use max if user has enough balance, otherwise min)
        const userRes = await pool.query(
          `SELECT u.r1_10_wins, u.r1_15_wins, u.room_1_wins, u.room_2_wins, u.room_3_wins,
                  w.available_balance, COALESCE(w.bonus_balance, 0) AS bonus_balance 
           FROM users u
           LEFT JOIN wallets w ON u.id = w.user_id 
           WHERE u.id = $1`,
          [userId]
        );
        if (!userRes.rows.length) {
          if (typeof ack === "function") ack({ ok: true, data: { state: "INSUFFICIENT_BALANCE" } });
          socket.emit("error", { code: "INSUFFICIENT_BALANCE", message: "User not found" });
          return;
        }

        const user = userRes.rows[0];
        const avail = Number(user.available_balance ?? 0);
        const bonus = Number(user.bonus_balance ?? 0);
        const effectiveBalance = avail + bonus;
        dbg(`rid=${rid} sid=${socket.id}`, "prequeue balance", { avail, bonus, effectiveBalance, min: safeBetMin, max: safeBetMax });

        if (effectiveBalance < safeBetMin) {
          if (typeof ack === "function") ack({ ok: true, data: { state: "INSUFFICIENT_BALANCE" } });
          socket.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance" });
          return;
        }

        let searchAmount = safeBetMin;
        if (effectiveBalance >= safeBetMax) {
          searchAmount = safeBetMax;
        }

        const roomNumber = determineRoomByBetAmount(searchAmount);
        if (!roomNumber) {
          if (typeof ack === "function") ack({ ok: true, data: { state: "INVALID_BET_AMOUNT" } });
          socket.emit("error", {
            code: "INVALID_BET_AMOUNT",
            message: `Invalid bet amount.`
          });
          return;
        }

        // Win Lock Constraint check: 15-win cap for the 10 Birr and 15 Birr price tiers
        let hasMaxWins = false;
        if (searchAmount === 10 && Number(user.r1_10_wins || 0) >= 15) hasMaxWins = true;
        if (searchAmount === 15 && Number(user.r1_15_wins || 0) >= 15) hasMaxWins = true;

        if (hasMaxWins) {
          if (typeof ack === "function") ack({ ok: true, data: { state: "TIER_LOCKED" } });
          socket.emit("error", {
            code: "TIER_LOCKED",
            message: `${searchAmount} Birr games are locked because you have reached the 15-win cap for this price.`
          });
          return;
        }

        // --- GLOBAL MOBILE APP LOCKOUT CHECK ---
        const socketHost = socket.handshake.headers.host || '';
        const socketIp = socket.handshake.address || '';
        const isSocketLocal =
          socketHost.includes('localhost') ||
          socketHost.includes('127.0.0.1') ||
          socketHost.includes('192.168.') ||
          socketHost.includes('10.0.2.2') ||
          socketHost.includes('::1') ||
          socketIp.includes('127.0.0.1') ||
          socketIp.includes('::1') ||
          process.env.NODE_ENV === 'development';

        if (!isWeb && !isSocketLocal) {
          const lockRes = await pool.query(`SELECT value FROM global_settings WHERE key = 'mobile_app_lockout'`);
          if (lockRes.rows.length > 0 && (lockRes.rows[0].value === true || lockRes.rows[0].value === 'true')) {
            if (typeof ack === "function") ack({ ok: true, data: { state: "APP_DEPRECATED" } });
            socket.emit("error", {
              code: "APP_DEPRECATED",
              message: "The mobile app is no longer supported. Please use the website to access your account."
            });
            return;
          }
        }

        // --- PLATFORM TIMER LOGIC ---
        let timerDuration = 30; // Default
        if (isWeb) {
          timerDuration = 30; // Web is always 30s
        } else {
          // Mobile tiered: R1=30, R2=25, R3=20
          if (roomNumber === 1) timerDuration = 30;
          else if (roomNumber === 2) timerDuration = 25;
          else if (roomNumber === 3) timerDuration = 20;
        }

        const ctx = `rid=${rid} sid=${socket.id} uid=${userId} bet=${searchAmount} isWeb=${isWeb}`;
        dbg(ctx, "verified token and room");

        // already in a game? -> NON-ERROR resume for XO, or block if in Spin/RPS
        const inGame = await redis.get(`in_game:${userId}`).catch(() => null);
        if (inGame) {
          const activeGame = activeGames.get(inGame);
          if (activeGame) {
            dbg(ctx, "IN_GAME_BLOCK", { inGame });
            socket.join(inGame);
            const symbol = activeGame.players.X === userId ? "X" : "O";
            socket.data = { matchId: inGame, userId, symbol };
            activeGame.sockets[symbol] = socket; // Replace zombie socket with live one
            if (activeGame.reconnectTimeout) clearTimeout(activeGame.reconnectTimeout);
            const opponentId = symbol === "X" ? activeGame.players.O : activeGame.players.X;
            const oppRes = await pool.query('SELECT username FROM users WHERE id = $1', [opponentId]).catch(() => ({ rows: [] }));
            const opponentUsername = oppRes.rows[0]?.username || 'Opponent';

            if (typeof ack === "function") ack({ 
              ok: true, 
              data: { 
                state: "IN_GAME", 
                matchId: inGame,
                symbol,
                board: activeGame.board,
                turn: activeGame.turn,
                timers: activeGame.timers,
                room: activeGame.room,
                opponentId,
                opponentUsername
              } 
            });

            socket.emit("resume_game", { 
              matchId: inGame,
              symbol,
              board: activeGame.board,
              turn: activeGame.turn,
              timers: activeGame.timers,
              room: activeGame.room,
              opponentId,
              opponentUsername
            });
            return;
          }
        }

        const otherActive = await getUserActiveGame(userId);
        if (otherActive.inGame && (otherActive.gameType === "spin" || otherActive.gameType === "rps")) {
          if (typeof ack === "function") ack({ ok: false, error: "ALREADY_IN_GAME", gameType: otherActive.gameType });
          socket.emit("error", {
            code: "ALREADY_IN_GAME",
            message: `You are already in an active ${otherActive.gameType.toUpperCase()} game.`
          });
          return;
        }

        if (inGame && !String(inGame).startsWith("rps") && !String(inGame).startsWith("spin")) {
          dbg(ctx, "Stale XO in_game key found in Redis, cleaning up", { inGame });
          await redis.del(`in_game:${userId}`).catch(() => {});
        }

        const queueKey = `queue:${searchAmount}`;
        await redis.sadd(MM_QUEUES_SET, queueKey).catch(() => { });
        dbg(ctx, "queueKey", queueKey);

        // socket already searching? Re-purge old queue entries cleanly instead of erroring out
        if (socketSearching.has(socket.id)) {
          dbg(ctx, "Re-purging active searching socket before re-enqueue");
          const oldQueueKey = socketSearching.get(socket.id);
          if (oldQueueKey) memQueueRemoveUser(oldQueueKey, userId);
          socketSearching.delete(socket.id);
          clearQueueTimeout(socket.id);
          await purgeUserFromAllQueues(userId);
        }

        // remove stale entry (this queue)
        const removed = await removeFromQueue(queueKey, userId);
        if (removed) dbg(ctx, "removed stale entry in this queue");
        memQueueRemoveUser(queueKey, userId); // also clean memory queue

        // enqueue
        const entry = {
          userId,
          username,
          socketId: socket.id,
          joinedAt: Date.now(),
          rid,
          betMin: safeBetMin,
          betMax: safeBetMax,
          searchAmount,
          betAmount: searchAmount, // backward compatibility
          room: roomNumber,
          timerDuration: timerDuration
        };
        await redis.rpush(queueKey, JSON.stringify(entry));
        // Always push to in-memory queue as well (critical fallback when Redis is down)
        memQueuePush(queueKey, entry);
        socketSearching.set(socket.id, queueKey);
        startQueueTimeout(socket, queueKey, userId);
        socket.emit("queue_status", {
          searching: true,
          room: roomNumber,
          roomName: ROOMS_CONFIG[roomNumber].name,
          betAmount: searchAmount,
          timerDuration: timerDuration,
          houseCutPercent: ROOMS_CONFIG[roomNumber].houseCutPercent
        });
        emitDebug(socket, "queued", { queueKey, entry });

        if (typeof ack === "function") ack({
          ok: true,
          data: {
            queued: true,
            ttlMs: QUEUE_TTL,
            room: roomNumber,
            roomName: ROOMS_CONFIG[roomNumber].name,
            betAmount: searchAmount,
            timerDuration: timerDuration,
            houseCutPercent: ROOMS_CONFIG[roomNumber].houseCutPercent
          }
        });

        // prune stale entries
        const now = Date.now();
        const current = await redis.lrange(queueKey, 0, -1);
        const fresh = current.filter(i => now - JSON.parse(i).joinedAt <= QUEUE_TTL);
        if (fresh.length !== current.length) {
          dbg(ctx, "prune", { before: current.length, after: fresh.length });
          await redis.del(queueKey);
          if (fresh.length) await redis.rpush(queueKey, ...fresh);
        }

        // matcher (with lock)
        const queueLen = await redis.llen(queueKey).catch(() => 0);
        if (DEBUG_MATCH) console.log(`[MM] queue ${queueKey} searchAmount=${searchAmount} len=${queueLen}`);

        dbg(ctx, "matcher: try lock", { lock: `lock:matcher:${searchAmount}` });
        const locked = await withRedisLock(redis, `lock:matcher:${searchAmount}`, 2000, async () => {
          dbg(ctx, "matcher: lock acquired");

          while ((await redis.llen(queueKey)) >= 2) {
            let popped = await lpopN(queueKey, 2);
            dbg(ctx, "matcher: popped raw", popped);

            if (!Array.isArray(popped)) popped = [popped].filter(Boolean);

            if (popped.length < 2) {
              if (popped.length === 1) await redis.lpush(queueKey, popped[0]);
              break;
            }

            let p1, p2;
            try {
              p1 = JSON.parse(popped[0]);
              p2 = JSON.parse(popped[1]);
            } catch {
              dbg(ctx, "matcher: JSON parse error; skip segment");
              continue;
            }

            if (!p1?.userId || !p2?.userId) { dbg(ctx, "matcher: malformed pair; skip"); continue; }

            if (p1.userId === p2.userId) {
              dbg(ctx, "same user twice; push p2 back to front");
              await redis.lpush(queueKey, JSON.stringify(p2));
              const nextRaw = await redis.lpop(queueKey);
              if (!nextRaw) {
                await redis.lpush(queueKey, JSON.stringify(p1));
                break;
              }
              p2 = JSON.parse(nextRaw);
            }

            let s1 = resolveActiveSocket(io, p1.userId, p1.socketId);
            let s2 = resolveActiveSocket(io, p2.userId, p2.socketId);

            if (!s1 || !s2) {
              dbg(ctx, "One or both sockets missing, re-queuing survivors", { s1: !!s1, s2: !!s2 });
              if (s1) {
                p1.socketId = s1.id;
                await redis.lpush(queueKey, JSON.stringify(p1));
              }
              if (s2) {
                p2.socketId = s2.id;
                await redis.lpush(queueKey, JSON.stringify(p2));
              }
              continue;
            }
            p1.socketId = s1.id;
            p2.socketId = s2.id;

            // Check shadow bans (3-win streak cooldown)
            const p1Banned = await isShadowBanned(p1.userId, p1.betMin, p1.betMax);
            const p2Banned = await isShadowBanned(p2.userId, p2.betMin, p2.betMax);

            if (p1Banned || p2Banned) {
              dbg(ctx, "matcher: shadow ban detected", { p1: p1.userId, p1Banned, p2: p2.userId, p2Banned });
              if (p1Banned && p2Banned) {
                await redis.rpush(queueKey, JSON.stringify(p1));
                await redis.rpush(queueKey, JSON.stringify(p2));
              } else if (p1Banned) {
                await redis.lpush(queueKey, JSON.stringify(p2));
                await redis.rpush(queueKey, JSON.stringify(p1));
              } else {
                await redis.lpush(queueKey, JSON.stringify(p1));
                await redis.rpush(queueKey, JSON.stringify(p2));
              }
              continue;
            }

            const lockResult = await acquireMatchLocks(p1.userId, p2.userId);
            if (!lockResult.ok) {
              dbg(ctx, "matcher: could not acquire locks, re-queuing survivors", lockResult.reason);
              if (lockResult.reason === "IN_GAME") {
                if (!lockResult.details.userId1) await redis.lpush(queueKey, JSON.stringify(p1));
                if (!lockResult.details.userId2) await redis.lpush(queueKey, JSON.stringify(p2));
              } else {
                await redis.lpush(queueKey, JSON.stringify(p1));
                await redis.lpush(queueKey, JSON.stringify(p2));
              }
              continue;
            }

            const matchId = uuidv4();
            try {
              await lockAndStartMatch(matchId, p1.userId, p2.userId, searchAmount);
            } catch (e) {
              dbg(ctx, "lockAndStartMatch: FAIL", String(e));
              await lockResult.release();

              let p1Bal = 0, p2Bal = 0;
              try {
                const balRes = await pool.query(
                  `SELECT user_id, (available_balance + COALESCE(bonus_balance, 0)) as balance FROM wallets WHERE user_id = ANY($1::uuid[])`,
                  [[p1.userId, p2.userId]]
                );
                for (const row of balRes.rows) {
                  if (row.user_id === p1.userId) p1Bal = Number(row.balance);
                  if (row.user_id === p2.userId) p2Bal = Number(row.balance);
                }
              } catch {}

              if (p1Bal < searchAmount) {
                s1.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." });
              } else {
                await redis.lpush(queueKey, JSON.stringify(p1));
              }

              if (p2Bal < searchAmount) {
                s2.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." });
              } else {
                await redis.lpush(queueKey, JSON.stringify(p2));
              }
              continue;
            }

            await lockResult.release();

            await Promise.all([
              purgeUserFromAllQueues(p1.userId),
              purgeUserFromAllQueues(p2.userId),
            ]);

            const players = { X: p1.userId, O: p2.userId };
            const sockets = { X: s1, O: s2 };

            const initialTimer = timerDuration;

            const game = {
              id: matchId,
              board: Array(9).fill("_"),
              turn: "X",
              players,
              sockets,
              timers: { X: initialTimer, O: initialTimer },
              betAmount: searchAmount,
              room: roomNumber,
              rangeX: `${p1.betMin}-${p1.betMax}`,
              rangeO: `${p2.betMin}-${p2.betMax}`,
              timerInterval: null,
              reconnectTimeout: null,
              startTimeout: null,
              status: "countdown",
              round: 1,
            };
            activeGames.set(matchId, game);

            if (sockets.X) sockets.X.data = { matchId, userId: players.X, symbol: "X" };
            if (sockets.O) sockets.O.data = { matchId, userId: players.O, symbol: "O" };

            io.in(userRoom(players.X)).socketsJoin(matchId);
            io.in(userRoom(players.O)).socketsJoin(matchId);

            socketSearching.delete(p1.socketId);
            socketSearching.delete(p2.socketId);
            clearQueueTimeout(p1.socketId);
            clearQueueTimeout(p2.socketId);
            sockets.X.emit("queue_status", { searching: false });
            sockets.O.emit("queue_status", { searching: false });

            await redis.set(`in_game:${players.X}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });
            await redis.set(`in_game:${players.O}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });

            const nameRes = await pool.query(
              `SELECT id, COALESCE(display_name, username, number::text) AS display_name FROM users WHERE id = ANY($1::uuid[])`,
              [[players.X, players.O]]
            ).catch(() => ({ rows: [] }));
            const nameMap = new Map(nameRes.rows.map(r => [String(r.id), r.display_name]));
            const nameX = nameMap.get(String(players.X)) || p1.username || players.X.slice(0, 8);
            const nameO = nameMap.get(String(players.O)) || p2.username || players.O.slice(0, 8);

            const payloadX = {
              matchId, youAre: "X", symbol: "X", opponentId: players.O, opponentUsername: nameO, opponentSymbol: "O", players,
              betAmount: Number(searchAmount), room: roomNumber,
              roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null,
              timerDuration: initialTimer,
              houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null
            };
            const payloadO = {
              matchId, youAre: "O", symbol: "O", opponentId: players.X, opponentUsername: nameX, opponentSymbol: "X", players,
              betAmount: Number(searchAmount), room: roomNumber,
              roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null,
              timerDuration: initialTimer,
              houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null
            };

            dbg(ctx, "emit match_found", { matchId, players });
            emitToUser(io, players.X, "match_found", payloadX);
            emitToUser(io, players.O, "match_found", payloadO);
            scheduleGameStart(io, matchId);
          }

          dbg(ctx, "matcher: exit");
        });

        dbg(`rid=${rid} sid=${socket.id}`, locked ? "matcher ran" : "matcher skipped (lock held)");

        // ── Retry matcher if lock was contended (race condition fix) ──
        // When two players join near-simultaneously, the second player's matcher
        // may fail to acquire the lock because the first player's (empty) matcher
        // still holds it. After the first player's lock expires, both are stuck
        // in the queue with no one to re-trigger matching. This retry fixes that.
        if (!locked) {
          const retryDelays = [300, 800, 1500];
          for (const delay of retryDelays) {
            setTimeout(async () => {
              try {
                // Bail if this user is no longer searching
                if (!socketSearching.has(socket.id)) return;
                const inGameCheck = await redis.get(`in_game:${userId}`).catch(() => null);
                if (inGameCheck) return;
                const retryQueueLen = await redis.llen(queueKey).catch(() => 0);
                if (retryQueueLen < 2) return;

                dbg(ctx, `matcher retry (${delay}ms delay)`);
                await withRedisLock(redis, `lock:matcher:${searchAmount}`, 2000, async () => {
                  while ((await redis.llen(queueKey)) >= 2) {
                    let popped = await lpopN(queueKey, 2);
                    if (!Array.isArray(popped)) popped = [popped].filter(Boolean);
                    if (popped.length < 2) {
                      if (popped.length === 1) await redis.lpush(queueKey, popped[0]);
                      break;
                    }

                    let p1, p2;
                    try { p1 = JSON.parse(popped[0]); p2 = JSON.parse(popped[1]); } catch { continue; }
                    if (!p1?.userId || !p2?.userId) continue;

                    if (p1.userId === p2.userId) {
                      await redis.lpush(queueKey, JSON.stringify(p2));
                      const nextRaw = await redis.lpop(queueKey);
                      if (!nextRaw) { await redis.lpush(queueKey, JSON.stringify(p1)); break; }
                      p2 = JSON.parse(nextRaw);
                    }

                    let s1 = resolveActiveSocket(io, p1.userId, p1.socketId);
                    let s2 = resolveActiveSocket(io, p2.userId, p2.socketId);
                    if (!s1 || !s2) {
                      if (s1) { p1.socketId = s1.id; await redis.lpush(queueKey, JSON.stringify(p1)); }
                      if (s2) { p2.socketId = s2.id; await redis.lpush(queueKey, JSON.stringify(p2)); }
                      continue;
                    }
                    p1.socketId = s1.id;
                    p2.socketId = s2.id;

                    const p1Banned = await isShadowBanned(p1.userId, p1.betMin, p1.betMax);
                    const p2Banned = await isShadowBanned(p2.userId, p2.betMin, p2.betMax);
                    if (p1Banned || p2Banned) {
                      if (p1Banned && p2Banned) { await redis.rpush(queueKey, JSON.stringify(p1)); await redis.rpush(queueKey, JSON.stringify(p2)); }
                      else if (p1Banned) { await redis.lpush(queueKey, JSON.stringify(p2)); await redis.rpush(queueKey, JSON.stringify(p1)); }
                      else { await redis.lpush(queueKey, JSON.stringify(p1)); await redis.rpush(queueKey, JSON.stringify(p2)); }
                      continue;
                    }

                    const lockResult = await acquireMatchLocks(p1.userId, p2.userId);
                    if (!lockResult.ok) {
                      if (lockResult.reason === "IN_GAME") {
                        if (!lockResult.details.userId1) await redis.lpush(queueKey, JSON.stringify(p1));
                        if (!lockResult.details.userId2) await redis.lpush(queueKey, JSON.stringify(p2));
                      } else {
                        await redis.lpush(queueKey, JSON.stringify(p1));
                        await redis.lpush(queueKey, JSON.stringify(p2));
                      }
                      continue;
                    }

                    const matchId = uuidv4();
                    try {
                      await lockAndStartMatch(matchId, p1.userId, p2.userId, searchAmount);
                    } catch (e) {
                      await lockResult.release();
                      let p1Bal = 0, p2Bal = 0;
                      try {
                        const balRes = await pool.query(`SELECT user_id, (available_balance + COALESCE(bonus_balance, 0)) as balance FROM wallets WHERE user_id = ANY($1::uuid[])`, [[p1.userId, p2.userId]]);
                        for (const row of balRes.rows) { if (row.user_id === p1.userId) p1Bal = Number(row.balance); if (row.user_id === p2.userId) p2Bal = Number(row.balance); }
                      } catch {}
                      if (p1Bal < searchAmount) { s1.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." }); } else { await redis.lpush(queueKey, JSON.stringify(p1)); }
                      if (p2Bal < searchAmount) { s2.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." }); } else { await redis.lpush(queueKey, JSON.stringify(p2)); }
                      continue;
                    }

                    await lockResult.release();
                    await Promise.all([purgeUserFromAllQueues(p1.userId), purgeUserFromAllQueues(p2.userId)]);

                    const players = { X: p1.userId, O: p2.userId };
                    const sockets = { X: s1, O: s2 };
                    const initialTimer = timerDuration;

                    const game = {
                      id: matchId, board: Array(9).fill("_"), turn: "X", players, sockets,
                      timers: { X: initialTimer, O: initialTimer }, betAmount: searchAmount,
                      room: roomNumber, rangeX: `${p1.betMin}-${p1.betMax}`, rangeO: `${p2.betMin}-${p2.betMax}`,
                      timerInterval: null, reconnectTimeout: null, startTimeout: null, status: "countdown", round: 1,
                    };
                    activeGames.set(matchId, game);

                    if (sockets.X) sockets.X.data = { matchId, userId: players.X, symbol: "X" };
                    if (sockets.O) sockets.O.data = { matchId, userId: players.O, symbol: "O" };
                    io.in(userRoom(players.X)).socketsJoin(matchId);
                    io.in(userRoom(players.O)).socketsJoin(matchId);
                    socketSearching.delete(p1.socketId);
                    socketSearching.delete(p2.socketId);
                    clearQueueTimeout(p1.socketId);
                    clearQueueTimeout(p2.socketId);
                    sockets.X.emit("queue_status", { searching: false });
                    sockets.O.emit("queue_status", { searching: false });

                    await redis.set(`in_game:${players.X}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });
                    await redis.set(`in_game:${players.O}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });

                    const nameRes = await pool.query(`SELECT id, COALESCE(display_name, username, number::text) AS display_name FROM users WHERE id = ANY($1::uuid[])`, [[players.X, players.O]]).catch(() => ({ rows: [] }));
                    const nameMap = new Map(nameRes.rows.map(r => [String(r.id), r.display_name]));
                    const nameX = nameMap.get(String(players.X)) || p1.username || players.X.slice(0, 8);
                    const nameO = nameMap.get(String(players.O)) || p2.username || players.O.slice(0, 8);

                    const payloadX = { matchId, youAre: "X", symbol: "X", opponentId: players.O, opponentUsername: nameO, opponentSymbol: "O", players, betAmount: Number(searchAmount), room: roomNumber, roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null, timerDuration: initialTimer, houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null };
                    const payloadO = { matchId, youAre: "O", symbol: "O", opponentId: players.X, opponentUsername: nameX, opponentSymbol: "X", players, betAmount: Number(searchAmount), room: roomNumber, roomName: roomNumber ? ROOMS_CONFIG[roomNumber].name : null, timerDuration: initialTimer, houseCutPercent: roomNumber ? ROOMS_CONFIG[roomNumber].houseCutPercent : null };

                    logAlways(`RETRY MATCHED rid=${rid}`, { matchId, X: players.X, O: players.O, bet: searchAmount });
                    emitToUser(io, players.X, "match_found", payloadX);
                    emitToUser(io, players.O, "match_found", payloadO);
                    scheduleGameStart(io, matchId);
                  }
                });
              } catch (retryErr) {
                console.error(`[MM] matcher retry error (${delay}ms):`, retryErr?.message);
              }
            }, delay);
          }
        }


        if (searchAmount === safeBetMax && safeBetMin < safeBetMax) {
          setTimeout(async () => {
            try {
              const currentQueue = socketSearching.get(socket.id);
              if (currentQueue !== `queue:${safeBetMax}`) return;

              const inGameCheck = await redis.get(`in_game:${userId}`).catch(() => null);
              if (inGameCheck) return;

              const removedCheck = await removeFromQueue(`queue:${safeBetMax}`, userId);
              if (!removedCheck) return;

              dbg(ctx, `500ms fallback triggered: ${safeBetMax} → ${safeBetMin}`);

              entry.searchAmount = safeBetMin;
              entry.betAmount = safeBetMin;
              entry.joinedAt = Date.now();

              const fallbackQueueKey = `queue:${safeBetMin}`;
              await redis.sadd(MM_QUEUES_SET, fallbackQueueKey).catch(() => { });

              await redis.rpush(fallbackQueueKey, JSON.stringify(entry));
              socketSearching.set(socket.id, fallbackQueueKey);
              startQueueTimeout(socket, fallbackQueueKey, userId);

              await withRedisLock(redis, `lock:matcher:${safeBetMin}`, 2000, async () => {
                while ((await redis.llen(fallbackQueueKey)) >= 2) {
                  let popped = await lpopN(fallbackQueueKey, 2);
                  if (!Array.isArray(popped)) popped = [popped].filter(Boolean);
                  if (popped.length < 2) {
                    if (popped.length === 1) await redis.lpush(fallbackQueueKey, popped[0]);
                    break;
                  }

                  let p1, p2;
                  try {
                    p1 = JSON.parse(popped[0]);
                    p2 = JSON.parse(popped[1]);
                  } catch { continue; }

                  if (!p1?.userId || !p2?.userId) continue;

                  if (p1.userId === p2.userId) {
                    await redis.lpush(fallbackQueueKey, JSON.stringify(p2));
                    const nextRaw = await redis.lpop(fallbackQueueKey);
                    if (!nextRaw) {
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p1));
                      break;
                    }
                    p2 = JSON.parse(nextRaw);
                  }

                  let s1 = resolveActiveSocket(io, p1.userId, p1.socketId);
                  let s2 = resolveActiveSocket(io, p2.userId, p2.socketId);

                  if (!s1 || !s2) {
                    if (s1) {
                      p1.socketId = s1.id;
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p1));
                    }
                    if (s2) {
                      p2.socketId = s2.id;
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p2));
                    }
                    continue;
                  }
                  p1.socketId = s1.id;
                  p2.socketId = s2.id;

                  const p1Banned = await isShadowBanned(p1.userId, p1.betMin, p1.betMax);
                  const p2Banned = await isShadowBanned(p2.userId, p2.betMin, p2.betMax);

                  if (p1Banned || p2Banned) {
                    if (p1Banned && p2Banned) {
                      await redis.rpush(fallbackQueueKey, JSON.stringify(p1));
                      await redis.rpush(fallbackQueueKey, JSON.stringify(p2));
                    } else if (p1Banned) {
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p2));
                      await redis.rpush(fallbackQueueKey, JSON.stringify(p1));
                    } else {
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p1));
                      await redis.rpush(fallbackQueueKey, JSON.stringify(p2));
                    }
                    continue;
                  }

                  const lockResult = await acquireMatchLocks(p1.userId, p2.userId);
                  if (!lockResult.ok) {
                    if (lockResult.reason === "IN_GAME") {
                      if (!lockResult.details.userId1) await redis.lpush(fallbackQueueKey, JSON.stringify(p1));
                      if (!lockResult.details.userId2) await redis.lpush(fallbackQueueKey, JSON.stringify(p2));
                    } else {
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p1));
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p2));
                    }
                    continue;
                  }

                  const matchId = uuidv4();
                  try {
                    await lockAndStartMatch(matchId, p1.userId, p2.userId, safeBetMin);
                  } catch (e) {
                    await lockResult.release();

                    let p1Bal = 0, p2Bal = 0;
                    try {
                      const balRes = await pool.query(
                        `SELECT user_id, (available_balance + COALESCE(bonus_balance, 0)) as balance FROM wallets WHERE user_id = ANY($1::uuid[])`,
                        [[p1.userId, p2.userId]]
                      );
                      for (const row of balRes.rows) {
                        if (row.user_id === p1.userId) p1Bal = Number(row.balance);
                        if (row.user_id === p2.userId) p2Bal = Number(row.balance);
                      }
                    } catch {}

                    if (p1Bal < safeBetMin) {
                      s1.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." });
                    } else {
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p1));
                    }

                    if (p2Bal < safeBetMin) {
                      s2.emit("error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." });
                    } else {
                      await redis.lpush(fallbackQueueKey, JSON.stringify(p2));
                    }
                    continue;
                  }

                  await lockResult.release();

                  await Promise.all([
                    purgeUserFromAllQueues(p1.userId),
                    purgeUserFromAllQueues(p2.userId),
                  ]);

                  const players = { X: p1.userId, O: p2.userId };
                  const sockets = { X: s1, O: s2 };
                  const fallbackRoom = determineRoomByBetAmount(safeBetMin);
                  const fallbackTimer = getInitialTimerForBetAmount(safeBetMin);

                  const game = {
                    id: matchId,
                    board: Array(9).fill("_"),
                    turn: "X",
                    players,
                    sockets,
                    timers: { X: fallbackTimer, O: fallbackTimer },
                    betAmount: safeBetMin,
                    room: fallbackRoom,
                    rangeX: `${p1.betMin}-${p1.betMax}`,
                    rangeO: `${p2.betMin}-${p2.betMax}`,
                    timerInterval: null,
                    reconnectTimeout: null,
                    startTimeout: null,
                    status: "countdown",
                    round: 1,
                  };
                  activeGames.set(matchId, game);

                  if (sockets.X) sockets.X.data = { matchId, userId: players.X, symbol: "X" };
                  if (sockets.O) sockets.O.data = { matchId, userId: players.O, symbol: "O" };

                  io.in(userRoom(players.X)).socketsJoin(matchId);
                  io.in(userRoom(players.O)).socketsJoin(matchId);

                  socketSearching.delete(p1.socketId);
                  socketSearching.delete(p2.socketId);
                  clearQueueTimeout(p1.socketId);
                  clearQueueTimeout(p2.socketId);
                  sockets.X.emit("queue_status", { searching: false });
                  sockets.O.emit("queue_status", { searching: false });

                  await redis.set(`in_game:${players.X}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });
                  await redis.set(`in_game:${players.O}`, matchId, "PX", IN_GAME_TTL_MS).catch(() => { });

                  const nameRes = await pool.query(
                    `SELECT id, COALESCE(display_name, username, number::text) AS display_name FROM users WHERE id = ANY($1::uuid[])`,
                    [[players.X, players.O]]
                  ).catch(() => ({ rows: [] }));
                  const nameMap = new Map(nameRes.rows.map(r => [String(r.id), r.display_name]));
                  const nameX = nameMap.get(String(players.X)) || p1.username || players.X.slice(0, 8);
                  const nameO = nameMap.get(String(players.O)) || p2.username || players.O.slice(0, 8);

                  const payloadX = {
                    matchId, youAre: "X", symbol: "X", opponentId: players.O, opponentUsername: nameO, opponentSymbol: "O", players,
                    betAmount: Number(safeBetMin), room: fallbackRoom,
                    roomName: fallbackRoom ? ROOMS_CONFIG[fallbackRoom].name : null,
                    timerDuration: fallbackTimer,
                    houseCutPercent: fallbackRoom ? ROOMS_CONFIG[fallbackRoom].houseCutPercent : null
                  };
                  const payloadO = {
                    matchId, youAre: "O", symbol: "O", opponentId: players.X, opponentUsername: nameX, opponentSymbol: "X", players,
                    betAmount: Number(safeBetMin), room: fallbackRoom,
                    roomName: fallbackRoom ? ROOMS_CONFIG[fallbackRoom].name : null,
                    timerDuration: fallbackTimer,
                    houseCutPercent: fallbackRoom ? ROOMS_CONFIG[fallbackRoom].houseCutPercent : null
                  };

                  emitToUser(io, players.X, "match_found", payloadX);
                  emitToUser(io, players.O, "match_found", payloadO);
                  scheduleGameStart(io, matchId);
                }
              });

            } catch (err) {
              console.error("[MM] Fallback timeout error:", err);
            }
          }, 500);
        }

        // ── Dynamic Cross-Queue Matching (Fast Fallback 0.5s) ──
        if (true) {
          const CROSS_QUEUE_DELAY = 500;
          const CROSS_QUEUE_MAP = {
            10: [25],
            25: [10, 50],
            50: [25, 100],
            100: [50, 250],
            250: [100, 500],
            500: [250, 1000],
            1000: [500]
          };
          const adjacentBets = CROSS_QUEUE_MAP[searchAmount] || [];

          if (adjacentBets.length > 0) {
            setTimeout(async () => {
              try {
                const stillSearching = socketSearching.has(socket.id);
                const inGameCheck = await redis.get(`in_game:${userId}`).catch(() => null);
                if (!stillSearching || inGameCheck) return;

                const primaryLen = await redis.llen(queueKey).catch(() => 0);
                if (primaryLen >= 2) return;

                for (const adjBet of adjacentBets) {
                  const adjQueueKey = `queue:${adjBet}`;
                  const adjLen = await redis.llen(adjQueueKey).catch(() => 0);
                  if (adjLen === 0) continue;

                  const crossLocked = await withRedisLock(redis, `lock:crossmatch:${searchAmount}:${adjBet}`, 2000, async () => {
                    const recheck = socketSearching.has(socket.id);
                    const recheckGame = await redis.get(`in_game:${userId}`).catch(() => null);
                    if (!recheck || recheckGame) return;

                    const raw = await redis.lpop(adjQueueKey);
                    if (!raw) return;

                    let opponent;
                    try { opponent = JSON.parse(raw); } catch { return; }
                    if (!opponent?.userId || opponent.userId === userId) {
                      await redis.lpush(adjQueueKey, raw);
                      return;
                    }

                    let oppSocket = resolveActiveSocket(io, opponent.userId, opponent.socketId);
                    if (!oppSocket || oppSocket.disconnected) {
                      await redis.lpush(adjQueueKey, raw);
                      return;
                    }
                    opponent.socketId = oppSocket.id;

                    // Check shadow bans
                    const p1Banned = await isShadowBanned(userId, safeBetMin, safeBetMax);
                    const p2Banned = await isShadowBanned(opponent.userId, opponent.betMin, opponent.betMax);

                    if (p1Banned || p2Banned) {
                      await redis.lpush(adjQueueKey, raw);
                      return;
                    }

                    const crossBet = Math.min(searchAmount, adjBet);

                    const lockResult = await acquireMatchLocks(userId, opponent.userId);
                    if (!lockResult.ok) {
                      await redis.lpush(adjQueueKey, raw);
                      return;
                    }

                    await removeAllOccurrencesFromQueue(queueKey, userId);
                    socketSearching.delete(socket.id);
                    clearQueueTimeout(socket.id);
                    socketSearching.delete(opponent.socketId);
                    clearQueueTimeout(opponent.socketId);

                    const crossMatchId = uuidv4();
                    try {
                      await lockAndStartMatch(crossMatchId, userId, opponent.userId, crossBet);
                    } catch (e) {
                      await lockResult.release();
                      await redis.rpush(queueKey, JSON.stringify(entry));
                      await redis.rpush(adjQueueKey, raw);
                      socketSearching.set(socket.id, queueKey);
                      socketSearching.set(opponent.socketId, adjQueueKey);
                      startQueueTimeout(socket, queueKey, userId);
                      const oppSocket = io.sockets.sockets.get(opponent.socketId);
                      if (oppSocket) {
                        startQueueTimeout(oppSocket, adjQueueKey, opponent.userId);
                      }
                      return;
                    }

                    await lockResult.release();

                    await Promise.all([
                      purgeUserFromAllQueues(userId),
                      purgeUserFromAllQueues(opponent.userId),
                    ]);

                    const players = { X: userId, O: opponent.userId };
                    const sockets = { X: socket, O: oppSocket };
                    const crossRoom = determineRoomByBetAmount(crossBet);
                    const crossTimer = getInitialTimerForBetAmount(crossBet);

                    const game = {
                      id: crossMatchId,
                      board: Array(9).fill("_"),
                      turn: "X",
                      players,
                      sockets,
                      timers: { X: crossTimer, O: crossTimer },
                      betAmount: crossBet,
                      room: crossRoom,
                      rangeX: `${safeBetMin}-${safeBetMax}`,
                      rangeO: `${opponent.betMin}-${opponent.betMax}`,
                      timerInterval: null,
                      reconnectTimeout: null,
                      startTimeout: null,
                      status: "countdown",
                      round: 1,
                      crossMatched: true,
                    };
                    activeGames.set(crossMatchId, game);

                    sockets.X.data = { matchId: crossMatchId, userId: players.X, symbol: "X" };
                    sockets.O.data = { matchId: crossMatchId, userId: players.O, symbol: "O" };

                    io.in(userRoom(players.X)).socketsJoin(crossMatchId);
                    io.in(userRoom(players.O)).socketsJoin(crossMatchId);

                    socket.emit("queue_status", { searching: false });
                    oppSocket.emit("queue_status", { searching: false });

                    await redis.set(`in_game:${players.X}`, crossMatchId, "PX", IN_GAME_TTL_MS).catch(() => { });
                    await redis.set(`in_game:${players.O}`, crossMatchId, "PX", IN_GAME_TTL_MS).catch(() => { });

                    const nameRes2 = await pool.query(
                      `SELECT id, COALESCE(display_name, username, number::text) AS display_name FROM users WHERE id = ANY($1::uuid[])`,
                      [[players.X, players.O]]
                    ).catch(() => ({ rows: [] }));
                    const nm2 = new Map(nameRes2.rows.map(r => [String(r.id), r.display_name]));
                    const nX = nm2.get(String(players.X)) || username || players.X.slice(0, 8);
                    const nO = nm2.get(String(players.O)) || opponent.username || players.O.slice(0, 8);

                    const payX = {
                      matchId: crossMatchId, youAre: "X", symbol: "X", opponentId: players.O, opponentUsername: nO, opponentSymbol: "O", players, betAmount: Number(crossBet), room: crossRoom,
                      roomName: crossRoom ? ROOMS_CONFIG[crossRoom].name : null,
                      timerDuration: crossTimer,
                      houseCutPercent: crossRoom ? ROOMS_CONFIG[crossRoom].houseCutPercent : null,
                      crossMatched: true,
                    };
                    const payO = {
                      matchId: crossMatchId, youAre: "O", symbol: "O", opponentId: players.X, opponentUsername: nX, opponentSymbol: "X", players, betAmount: Number(crossBet), room: crossRoom,
                      roomName: crossRoom ? ROOMS_CONFIG[crossRoom].name : null,
                      timerDuration: crossTimer,
                      houseCutPercent: crossRoom ? ROOMS_CONFIG[crossRoom].houseCutPercent : null,
                      crossMatched: true,
                    };

                    emitToUser(io, players.X, "match_found", payX);
                    emitToUser(io, players.O, "match_found", payO);
                    scheduleGameStart(io, crossMatchId);
                  });
                  if (crossLocked) break;
                }
              } catch (e) {
                console.warn("[MM] Cross-queue error:", e?.message || e);
              }
            }, CROSS_QUEUE_DELAY);
          }
        }
      } catch (err) {
        logAlways(`EXCEPTION find_match rid=${rid} sid=${socket.id} uid=${userId || "?"} err=${String(err)}`);
        socket.emit("error", { code: "MATCH_ERROR", message: "Matchmaking error" });
        if (typeof ack === "function") ack({ ok: true, data: { state: "MATCH_ERROR" } });
      }
    });

    // -------------------------------------------------------
    // CANCEL SEARCH
    // -------------------------------------------------------
    socket.on("cancel_find_match", async ({ token }, ack) => {
      let userId = null;
      try {
        const decoded = verifyToken(token);
        userId = decoded.sub || decoded.id;

        // CRITICAL: If already matched/in-game, deny cancellation
        const inGameId = await redis.get(`in_game:${userId}`).catch(() => null);
        if (inGameId) {
          console.log(`[MM] Denying cancel for ${userId} - Already matched in ${inGameId}`);
          if (typeof ack === "function") ack({ ok: false, error: "ALREADY_MATCHED", matchId: inGameId });
          return;
        }

        const queueKey = socketSearching.get(socket.id);
        if (queueKey) {
          await removeAllOccurrencesFromQueue(queueKey, userId);
          socketSearching.delete(socket.id);
          clearQueueTimeout(socket.id);
        }
        await purgeUserFromAllQueues(userId); // belt & suspenders

        socket.emit("queue_status", { searching: false });
        if (typeof ack === "function") ack({ ok: true, data: { removed: !!queueKey } });
      } catch (e) {
        if (typeof ack === "function") ack({ ok: false, error: "Cancel failed" });
      }
    });

    // NOTE: auto-register + light disconnect cleanup were duplicated here previously.
    // Auto-register runs once at the top of the connection handler; the main
    // disconnect handler below already calls removeUserSocket(). Both removed to
    // avoid a redundant per-connection jwt.verify and a second disconnect listener.

    // -------------------------------------------------------
    // FRIEND INVITE (lookup + send)
    // -------------------------------------------------------
    socket.on("friend_invite", async ({ token: tkn, targetUsername, betAmount: rawBet, gameType: rawGameType }) => {
      try {
        const decoded = verifyToken(tkn);
        const senderId = decoded.sub || decoded.id;
        rememberUser(senderId);
        rememberUserSocket(socket, senderId);

        const senderBan = await getUserBanState(senderId);
        if (senderBan.banned) {
          return socket.emit("friend_invite_result", { ok: false, reason: "account_banned" });
        }

        const safeBet = Number(rawBet) || 0;
        const isLookupOnly = safeBet <= 0;
        const gameType = (rawGameType === 'rps') ? 'rps' : 'xo';

        if (!isLookupOnly) {
          const fmAccess = await checkGameplayFeatureAccess(senderId, 'feature_friend_match', decoded.role);
          if (!fmAccess.allowed) {
            return socket.emit("friend_invite_result", { ok: false, reason: fmAccess.code.toLowerCase(), message: fmAccess.message });
          }
        }

        // Validate bet only when actually sending an invite (not lookup)
        if (!isLookupOnly && (!Number.isFinite(safeBet) || safeBet <= 0)) {
          return socket.emit("friend_invite_result", { ok: false, reason: "invalid_bet" });
        }

        // Fetch target with win caps (no balance exposed)
        const targetRes = await pool.query(
          `SELECT u.id, u.username, u.r1_10_wins, u.r1_15_wins, u.r1_25_wins, u.r1_50_wins, u.r1_99_wins,
                  COALESCE(w.available_balance,0) as balance
           FROM users u LEFT JOIN wallets w ON u.id=w.user_id
           WHERE LOWER(u.username)=LOWER($1)`, [targetUsername]
        );
        if (!targetRes.rows.length) return socket.emit("friend_invite_result", { ok: false, reason: "user_not_found" });
        const target = targetRes.rows[0];
        if (target.id === senderId) return socket.emit("friend_invite_result", { ok: false, reason: "cannot_invite_self" });

        // Online detection + unified active-game guard (XO, Spin, RPS)
        const targetOnline = userSockets.has(target.id) || (io.sockets && Array.from(io.sockets.sockets.values()).some(s => String(s.data?.userId) === String(target.id) && !s.disconnected));
        const [targetActive, senderActive] = await Promise.all([
          getUserActiveGame(target.id),
          getUserActiveGame(senderId),
        ]);
        if (!isLookupOnly && senderActive.inGame && (senderActive.gameType !== "xo" || activeGames.has(senderActive.roomId))) {
          return socket.emit("friend_invite_result", { ok: false, reason: "sender_in_game", gameType: senderActive.gameType });
        }
        const status = targetActive.inGame ? "in_game" : (targetOnline ? "online" : "offline");

        // Sender balance + caps
        const senderRes = await pool.query(
          `SELECT COALESCE(w.available_balance,0) as balance,
                  u.username, u.r1_10_wins, u.r1_15_wins, u.r1_25_wins, u.r1_50_wins, u.r1_99_wins
           FROM users u LEFT JOIN wallets w ON u.id=w.user_id
           WHERE u.id=$1`, [senderId]
        );
        const sender = senderRes.rows[0] || {};
        const senderUsername = sender.username || decoded.username || 'Player';
        const senderBalance = Number(sender.balance || 0);

        // Build caps for lock checks
        const senderCaps = { r1_10: sender.r1_10_wins || 0, r1_15: sender.r1_15_wins || 0, r1_25: sender.r1_25_wins || 0, r1_50: sender.r1_50_wins || 0, r1_99: sender.r1_99_wins || 0 };
        const targetCaps = { r1_10: target.r1_10_wins || 0, r1_15: target.r1_15_wins || 0, r1_25: target.r1_25_wins || 0, r1_50: target.r1_50_wins || 0, r1_99: target.r1_99_wins || 0 };
        const targetBalance = Number(target.balance || 0);

        // Validate balances & win caps (15 wins cap for 10 & 15 Birr) before allowing sending the invite
        if (!isLookupOnly) {
          if (senderBalance < safeBet || targetBalance < safeBet) {
            return socket.emit("friend_invite_result", { ok: false, reason: "insufficient_balance" });
          }
          if (gameType === 'xo') {
            if (safeBet === 10 && ((sender.r1_10_wins || 0) >= 15 || (target.r1_10_wins || 0) >= 15)) {
              return socket.emit("friend_invite_result", { ok: false, reason: "tier_locked" });
            }
            if (safeBet === 15 && ((sender.r1_15_wins || 0) >= 15 || (target.r1_15_wins || 0) >= 15)) {
              return socket.emit("friend_invite_result", { ok: false, reason: "tier_locked" });
            }
          }
        }

        socket.emit("friend_invite_result", {
          ok: true,
          target: {
            id: target.id,
            username: target.username,
            status,
            activeGameType: targetActive.inGame ? targetActive.gameType : null,
          },
          senderBalance,
          targetBalance,
          senderCaps,
          targetCaps,
          betAmount: safeBet,
          gameType,
        });

        // Only send the actual invite if a real bet was specified and target is online
        if (!isLookupOnly && status === "online") {
          // Race condition guard: use sorted pair key so A→B and B→A share the same lock
          const pairKey = [senderId, target.id].sort().join(":");
          const inviteKey = `friend_inv:${pairKey}`;

          // Check for existing mutual invite
          let existingData = _memFriendInvites.get(pairKey);
          if ((!existingData || existingData.expiresAt <= Date.now()) && isRedisUp()) {
            const raw = await redis.get(inviteKey).catch(() => null);
            if (raw) {
              try { existingData = JSON.parse(raw); } catch {}
            }
          }

          if (existingData && existingData.expiresAt > Date.now()) {
            if (existingData.senderId === target.id) {
              // Mutual invite! Auto-accept: the first sender's invite wins
              _memFriendInvites.delete(pairKey);
              if (isRedisUp()) await redis.del(inviteKey).catch(() => {});
              console.log(`[FRIEND MATCH] Mutual invite detected: ${senderId} <-> ${target.id}, auto-starting match (${existingData.gameType || 'xo'})`);
              try {
                if (existingData.gameType === 'rps') {
                  const { startDirectRPSMatch } = require('../games/rps/rpsSocketHandler');
                  await startDirectRPSMatch(io, existingData.senderId, senderId, safeBet);
                } else {
                  const result = await startDirectMatch(io, existingData.senderId, senderId, safeBet);
                  console.log(`[FRIEND MATCH XO] Mutual match started: ${result.matchId}`);
                }
              } catch (e) {
                console.error("[FRIEND MATCH] Mutual match failed:", e.message);
                socket.emit("error", { message: e.message || "Failed to start friend match" });
              }
              return;
            }
            // Same sender re-sending — just update the TTL
          }

          const inviteObj = {
            senderId,
            senderName: senderUsername,
            targetId: target.id,
            betAmount: safeBet,
            gameType,
            expiresAt: Date.now() + 45000,
          };

          _memFriendInvites.set(pairKey, inviteObj);
          if (isRedisUp()) {
            await redis.set(inviteKey, JSON.stringify(inviteObj), "PX", 45000).catch(() => {});
          }

          emitToUser(io, target.id, "friend_invite_received", {
            fromUserId: senderId,
            fromUsername: senderUsername,
            betAmount: safeBet,
            gameType,
          });
        }
      } catch (e) {
        console.error("[FRIEND MATCH] friend_invite error:", e.message);
        socket.emit("friend_invite_result", { ok: false, reason: "invite_failed" });
      }
    });

    // -------------------------------------------------------
    // FRIEND INVITE RESPONSE (accept/decline)
    // -------------------------------------------------------
    socket.on("friend_invite_response", async ({ token: tkn, senderId, accept, betAmount, gameType: clientGameType }) => {
      try {
        const decoded = verifyToken(tkn);
        const responderId = decoded.sub || decoded.id;
        rememberUser(responderId);
        rememberUserSocket(socket, responderId);

        const pairKey = [senderId, responderId].sort().join(":");
        const inviteKey = `friend_inv:${pairKey}`;

        let inviteData = _memFriendInvites.get(pairKey);
        if ((!inviteData || inviteData.expiresAt <= Date.now()) && isRedisUp()) {
          const raw = await redis.get(inviteKey).catch(() => null);
          if (raw) {
            try { inviteData = JSON.parse(raw); } catch {}
          }
        }

        if (!inviteData || inviteData.expiresAt <= Date.now()) {
          _memFriendInvites.delete(pairKey);
          return socket.emit("error", { message: "Invite expired" });
        }

        _memFriendInvites.delete(pairKey);
        if (isRedisUp()) await redis.del(inviteKey).catch(() => {});

        const effectiveGameType = inviteData.gameType || clientGameType || 'xo';
        const effectiveBet = Number(inviteData.betAmount || betAmount);

        if (!accept) {
          // Fetch responder username so sender sees who declined
          const responderRes = await pool.query(`SELECT username FROM users WHERE id=$1`, [responderId]);
          const responderName = responderRes.rows[0]?.username || 'Your friend';
          emitToUser(io, senderId, "friend_invite_declined", { byUserId: responderId, byUsername: responderName });
          return;
        }

        const [senderBan, responderBan] = await Promise.all([
          getUserBanState(senderId),
          getUserBanState(responderId),
        ]);
        if (senderBan.banned || responderBan.banned) {
          return socket.emit("error", { code: "ACCOUNT_BANNED", message: "A player account is banned from playing games." });
        }

        const [senderActive, responderActive] = await Promise.all([
          getUserActiveGame(senderId),
          getUserActiveGame(responderId),
        ]);
        const senderBlocked = senderActive.inGame && (senderActive.gameType !== "xo" || activeGames.has(senderActive.roomId));
        const responderBlocked = responderActive.inGame && (responderActive.gameType !== "xo" || activeGames.has(responderActive.roomId));
        if (senderBlocked || responderBlocked) {
          return socket.emit("error", {
            code: "ALREADY_IN_GAME",
            message: "One of the players is already in an active game",
          });
        }

        if (effectiveGameType === 'rps') {
          const { startDirectRPSMatch } = require('../games/rps/rpsSocketHandler');
          const rpsResult = await startDirectRPSMatch(io, senderId, responderId, effectiveBet);
          console.log(`[FRIEND MATCH RPS] Started: ${rpsResult.roomId}`);
        } else {
          const result = await startDirectMatch(io, senderId, responderId, effectiveBet);
          console.log(`[FRIEND MATCH XO] Started: ${result.matchId}`);
        }
      } catch (e) {
        console.error("[FRIEND MATCH] Error starting match:", e.message);
        socket.emit("error", { message: e.message || "Failed to start friend match" });
      }
    });

    // ---------------- Moves ----------------
    socket.on("make_move", async ({ matchId, index }) => {
      const game = activeGames.get(matchId);
      if (!game) return socket.emit("error", { message: "Invalid game" });

      const userId = socket.data?.userId;

      // Derive symbol exclusively from server state to prevent client spoofing
      const symbol = game.players.X === userId ? "X" : (game.players.O === userId ? "O" : null);
      if (!symbol || !isValidMove(game, index, symbol)) {
        return;
      }

      game.board[index] = symbol;
      game.turn = opposite(symbol);
      game.lastMoveTime = Date.now();

      const moveObj = {
        index,
        symbol,
        user: userId,
        ts: new Date().toISOString(),
        timers: { X: game.timers.X, O: game.timers.O }
      };
      saveMove(matchId, moveObj).catch(e => console.error("saveMove error:", e));

      io.to(matchId).emit("move_made", {
        index, symbol, board: game.board, turn: game.turn, timers: game.timers, round: game.round || 1,
      });

      startTimer(io, matchId);

      if (checkWin(game.board, symbol)) {
        clearInterval(game.timerInterval);
        const { prize } = calculatePrize(game.betAmount); // use room-specific cut
        const prizeBirr = Number(prize); // TRANSLATOR: Send Birr to client
        await finishAndPayout(matchId, symbol, userId, prize);
        io.to(matchId).emit("game_won", { winnerSymbol: symbol, winnerId: userId, reason: "win", prizeAmount: prizeBirr });
        cleanupGame(matchId);
        return;
      }

      if (checkDraw(game.board)) {
        // Board is full — no winner yet, so start the next round automatically
        game.round = (game.round || 1) + 1;
        game.board = [...INITIAL_BOARD];
        game.turn = "X";
        game.timers = { X: game.timers.O, O: game.timers.X };

        const oldPlayers = { ...game.players };
        const oldSockets = { ...game.sockets };
        game.players = { X: oldPlayers.O, O: oldPlayers.X };
        game.sockets = { X: oldSockets.O, O: oldSockets.X };

        if (game.sockets.X) game.sockets.X.data = { ...game.sockets.X.data, symbol: "X" };
        if (game.sockets.O) game.sockets.O.data = { ...game.sockets.O.data, symbol: "O" };

        // Emit new_round to both players — no draw event, game continues automatically
        const roundPayloadX = {
          id: game.id,
          board: game.board,
          turn: game.turn,
          players: game.players,
          timers: game.timers,
          betAmount: game.betAmount,
          symbol: "X",
          opponentSymbol: "O",
          youAre: "X",
          room: game.room,
          roundNumber: game.round,
          roomName: game.room ? ROOMS_CONFIG[game.room].name : null
        };
        const roundPayloadO = {
          id: game.id,
          board: game.board,
          turn: game.turn,
          players: game.players,
          timers: game.timers,
          betAmount: game.betAmount,
          symbol: "O",
          opponentSymbol: "X",
          youAre: "O",
          room: game.room,
          roundNumber: game.round,
          roomName: game.room ? ROOMS_CONFIG[game.room].name : null
        };

        emitToUser(io, game.players.X, "new_round", roundPayloadX);
        emitToUser(io, game.players.O, "new_round", roundPayloadO);

        // No pre-match delay on subsequent rounds, timer just restarts
        startTimer(io, matchId);
      }
    });

    // ---------------- Leave / Forfeit ----------------
    socket.on("leave_match", async ({ token, matchId }, ack) => {
      try {
        const { sub: userId } = verifyToken(token);
        rememberUser(userId);
        rememberUserSocket(socket, userId);

        const game = activeGames.get(matchId);
        if (!game) { if (typeof ack === "function") ack({ ok: true, data: { done: true } }); return; }
        const mySymbol = game.players.X === userId ? "X" : (game.players.O === userId ? "O" : null);
        if (!mySymbol) { if (typeof ack === "function") ack({ ok: false, error: "Not your game" }); return; }
        const opponentSymbol = opposite(mySymbol);
        const winnerId = game.players[opponentSymbol];
        const { prize } = calculatePrize(game.betAmount); // use room-specific cut
        const prizeBirr = Number(prize); // TRANSLATOR: Send Birr

        await finishAndPayout(matchId, opponentSymbol, winnerId, prize).catch(e => console.error(e));
        emitToUser(io, game.players[opponentSymbol], "opponent_forfeited", { prizeAmount: prizeBirr });
        io.to(matchId).emit("game_won", { winnerSymbol: opponentSymbol, winnerId, reason: "opponent_left", prizeAmount: prizeBirr });
        cleanupGame(matchId);
        if (typeof ack === "function") ack({ ok: true, data: { done: true } });
      } catch (e) {
        if (typeof ack === "function") ack({ ok: false, error: "Leave failed" });
      }
    });

    socket.on("leave_room", async ({ token }) => {
      try {
        const { sub: userId } = verifyToken(token);
        await redis.del(`in_game:${userId}`).catch(() => { });
      } catch (e) { }
    });

    // ---------------- Disconnect / Reconnect ----------------
    socket.on("disconnect", async () => {
      const qKey = socketSearching.get(socket.id);
      const { userId, matchId, symbol } = socket.data || {};
      if (userId) removeUserSocket(userId, socket.id);

      // Remove from Redis online_users set when user has no more active sockets
      if (userId) {
        const remaining = userSockets.get(String(userId)) || userSockets.get(userId);
        if (!remaining || remaining.size === 0) {
          try { redis.srem('online_users', String(userId)).catch(() => { }); } catch { }
        }
      }

      // If searching → remove from this queue and clear timer
      if (qKey) {
        try {
          if (userId) await removeAllOccurrencesFromQueue(qKey, userId);
          else {
            const items = await redis.lrange(qKey, 0, -1);
            for (const raw of items) {
              try {
                const entry = JSON.parse(raw);
                if (entry.socketId === socket.id) {
                  await redis.lrem(qKey, 1, raw);
                  break;
                }
              } catch { }
            }
          }
        } catch { }
        socketSearching.delete(socket.id);
        clearQueueTimeout(socket.id);
        socket.emit?.("queue_status", { searching: false });
      }

      // Also purge any duplicates the user might have across queues
      if (userId) { try { await purgeUserFromAllQueues(userId); } catch { } }

      // In-game grace → then forfeit
      if (!matchId || !activeGames.has(matchId)) return;
      const game = activeGames.get(matchId);
      
      // Prevent stale sockets from triggering a reconnect/forfeit timeout
      if (game.sockets && game.sockets[symbol] && game.sockets[symbol].id !== socket.id) {
        console.log(`[DISCONNECT] Ignore disconnect from stale socket ${socket.id} for user ${userId}`);
        return;
      }

      if (game.reconnectTimeout) clearTimeout(game.reconnectTimeout);

      game.reconnectTimeout = setTimeout(async () => {
        const gNow = activeGames.get(matchId);
        if (!gNow || gNow.finished) return;
        if (await cancelCountdownAndRefund(io, matchId, "countdown_disconnect")) return;
        const opponentSymbol = symbol === "X" ? "O" : "X";
        const winnerId = gNow.players[opponentSymbol];
        const { prize } = calculatePrize(gNow.betAmount); // use room-specific cut
        await finishAndPayout(matchId, opponentSymbol, winnerId, prize).catch(err =>
          console.error("finishAndPayout forfeit err:", err)
        );
        emitToUser(io, gNow.players[opponentSymbol], "opponent_forfeited");
        cleanupGame(matchId);
      }, RECONNECT_GRACE);
    });

    // === REMATCH: Sender requests a rematch ===========================
    socket.on("rematch_request", async ({ token, opponentId, amount }, ack) => {
      try {
        const decoded = verifyToken(token);
        const userId = decoded.sub || decoded.id;
        socket.data = { ...(socket.data || {}), userId };
        rememberUser(userId);
        rememberUserSocket(socket, userId);

        const rematchBan = await getUserBanState(userId);
        if (rematchBan.banned) {
          return ack?.({ ok: false, error: "ACCOUNT_BANNED" });
        }

        amount = Number(amount || 0);
        if (!opponentId || amount <= 0) {
          return ack?.({ ok: false, error: "Invalid rematch payload" });
        }

        const lockOk = await withRematchLock(userId, opponentId, 1500, async () => {
          await putRematchOffer(userId, opponentId, { from: userId, to: opponentId, amount, ts: Date.now() });
        });
        if (!lockOk) return ack?.({ ok: false, error: "Busy" });

        // Fetch sender's username for the offer notification
        let fromUsername = "Opponent";
        try {
          const userRow = await pool.query("SELECT username, number FROM users WHERE id = $1", [userId]);
          if (userRow.rows.length) fromUsername = userRow.rows[0].username || `User ${(userRow.rows[0].number || '').slice(-4)}`;
        } catch (e) { /* fallback to "Opponent" */ }

        socket.emit("rematch_waiting", { opponentId, amount, ttlMs: REMATCH_TTL });
        emitToUser(io, opponentId, "rematch_offer", { fromUserId: userId, fromUsername, amount });

        ack?.({ ok: true });
      } catch (e) {
        ack?.({ ok: false, error: "Auth failed" });
      }
    });

    // === EMOJI: Send emoji to opponent ================================
    const ALLOWED_XO_EMOJIS = new Set(["😂", "🔥", "👏", "😮", "😎", "👍", "😭", "🤯", "😡", "🎉"]);
    socket.on("send_emoji", ({ matchId, emoji }) => {
      if (!matchId || typeof emoji !== "string" || !ALLOWED_XO_EMOJIS.has(emoji)) return;
      const now = Date.now();
      if (now - (socket.data?.lastEmojiAt || 0) < 700) return;
      socket.data = { ...(socket.data || {}), lastEmojiAt: now };
      socket.to(matchId).emit("emoji_received", { emoji, senderId: socket.data?.userId });
    });

    // === REMATCH: Receiver answers (accept/decline) ===================
    socket.on("rematch_response", async ({ token, opponentId, accept, amount }, ack) => {
      try {
        const decoded = verifyToken(token);
        const userId = decoded.sub || decoded.id;
        socket.data = { ...(socket.data || {}), userId };
        rememberUser(userId);
        rememberUserSocket(socket, userId);

        const rematchBan = await getUserBanState(userId);
        if (rematchBan.banned) {
          return ack?.({ ok: false, error: "ACCOUNT_BANNED" });
        }

        amount = Number(amount || 0);
        const offer = await getRematchOffer(userId, opponentId) || await getRematchOffer(opponentId, userId);
        if (!offer) return ack?.({ ok: false, error: "No offer found" });

        // Best-effort ensure same pair; prefer sender's amount if omitted
        if (!amount) amount = Number(offer.amount || 0);

        await clearRematchOffer(userId, opponentId);

        if (!accept) {
          emitToUser(io, opponentId, "rematch_result", { accepted: false });
          return ack?.({ ok: true });
        }

        // Try direct, immediate match (will apply same house cut + 3s delay)
        try {
          const { matchId, X, O } = await startDirectMatch(io, userId, opponentId, Number(amount || 0), true);

          // Optional: notify that we're transitioning
          emitToUser(io, userId, "rematch_result", { accepted: true, matchId, youAre: X === userId ? "X" : "O" });
          emitToUser(io, opponentId, "rematch_result", { accepted: true, matchId, youAre: X === opponentId ? "X" : "O" });
          ack?.({ ok: true, matchId });
        } catch (err) {
          const msg = String(err || "");
          // Propagate specific reasons
          if (msg.startsWith("OPPONENT_OFFLINE")) {
            emitToUser(io, opponentId, "rematch_result", { accepted: true, error: "Opponent offline" });
            return ack?.({ ok: false, error: "Opponent offline" });
          }
          if (msg.includes("INSUFFICIENT_BALANCE")) {
            // Let each side know their own status
            emitToUser(io, userId, "rematch_result", { accepted: true, error: "Insufficient balance for rematch" });
            emitToUser(io, opponentId, "rematch_result", { accepted: true, error: "Opponent has insufficient balance" });
            emitToUser(io, userId, "error", { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance for rematch" });
            emitToUser(io, opponentId, "error", { code: "INSUFFICIENT_BALANCE", message: "Opponent has insufficient balance" });
            return ack?.({ ok: false, error: "Insufficient balance" });
          }
          if (msg.includes("ALREADY_IN_GAME") || msg.includes("BUSY")) {
            emitToUser(io, userId, "rematch_result", { accepted: true, error: "Player is already in another match" });
            emitToUser(io, opponentId, "rematch_result", { accepted: true, error: "Player is already in another match" });
            return ack?.({ ok: false, error: "Player is already in another match" });
          }
          // Unknown failure
          emitToUser(io, userId, "rematch_result", { accepted: true, error: "Failed to start rematch" });
          emitToUser(io, opponentId, "rematch_result", { accepted: true, error: "Failed to start rematch" });
          ack?.({ ok: false, error: "Failed to start rematch" });
        }
      } catch (e) {
        ack?.({ ok: false, error: "Auth failed" });
      }
    });

    socket.on("cancel_rematch", async ({ token, opponentId }, ack) => {
      try {
        const { sub: userId } = verifyToken(token);
        await clearRematchOffer(userId, opponentId);
        emitToUser(io, opponentId, "rematch_cancelled", {});
        ack?.({ ok: true });
      } catch (e) {
        ack?.({ ok: false, error: "Auth failed" });
      }
    });

    socket.on("reconnect_match", ({ token, matchId }) => {
      try {
        const { sub: userId } = verifyToken(token);
        rememberUser(userId);
        rememberUserSocket(socket, userId);

        const game = activeGames.get(matchId);
        if (!game) return socket.emit("error", { message: "Game expired" });

        const symbol = (game.players.X === userId ? "X" : (game.players.O === userId ? "O" : null));
        if (!symbol) return socket.emit("error", { message: "Not your game" });

        if (game.reconnectTimeout) clearTimeout(game.reconnectTimeout);
        game.sockets[symbol] = socket;
        socket.data = { matchId, userId, symbol };
        socket.join(matchId);

        const opponentSymbol = symbol === "X" ? "O" : "X";
        const opponentSocket = game.sockets[opponentSymbol];
        if (opponentSocket) {
          opponentSocket.emit("opponent_reconnected", { symbol });
        }

        socket.emit("reconnected", {
          matchId, symbol, board: game.board, turn: game.turn, timers: game.timers,
          room: game.room,
          roomName: game.room ? ROOMS_CONFIG[game.room].name : null
        });
      } catch (e) {
        socket.emit("error", { message: "Reconnect failed" });
      }
    });

    socket.on("get_game_state", async ({ token, matchId }, ack) => {
      try {
        const { sub: userId } = verifyToken(token);
        const game = activeGames.get(matchId);
        if (!game) {
          return ack?.({ ok: false, error: "Game not found or expired" });
        }
        const symbol = game.players.X === userId ? "X" : (game.players.O === userId ? "O" : null);
        if (!symbol) {
          return ack?.({ ok: false, error: "Not your game" });
        }
        
        const opponentId = symbol === "X" ? game.players.O : game.players.X;
        const oppRes = await pool.query('SELECT username FROM users WHERE id = $1', [opponentId]).catch(() => ({ rows: [] }));
        const opponentUsername = oppRes.rows[0]?.username || 'Opponent';

        ack?.({
          ok: true,
          matchId,
          symbol,
          board: game.board,
          turn: game.turn,
          timers: game.timers,
          room: game.room,
          roomName: game.room ? ROOMS_CONFIG[game.room].name : null,
          opponentId,
          opponentUsername,
          status: game.status
        });
      } catch (err) {
        ack?.({ ok: false, error: "Auth or lookup failed" });
      }
    });
  });
}

const emitToUserEvent = (userId, event, payload) => {
  if (globalIo) {
    emitToUser(globalIo, userId, event, payload);
  }
};

module.exports = {
  setupGameSocket,
  ROOMS_CONFIG,
  determineRoomByBetAmount,
  activeGames,
  emitToUserEvent,
  finishAndPayout,
  isUserOnline,
  userSockets,
  memoryQueues,
  memQueueLen,
};