// src/socket/spinRoom.js
// ────────────────────────────────────────────────────────────────────────────
// Spin room state machine + Socket.IO event handlers.
// Server-authoritative: the winning slice is determined AT LOCK TIME,
// before any animation plays on any client.
//
// Room lifecycle: waiting → locked → spinning → resolved → payout → reset
// ────────────────────────────────────────────────────────────────────────────
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");
const jwt = require("jsonwebtoken");
const { pool, redis, getGlobalSetting } = require("../db/index");
const { debitWager, creditWinnings, refundWager, calculateSpinPrize } = require("../services/spinWalletService");
const { scheduleBotFill, getBot } = require("./spinBot");
const { createRealHouseScheduler } = require("./spinHouseScheduler");
const { getUserActiveGame, registerActiveGameProviders } = require("../services/activeGameService");
const { getUserBanState } = require("../middleware/Auth");
const { checkGameplayFeatureAccess } = require("../middleware/Feature");
const { SETTING_KEYS } = require("../constants/settingKeys");
const {
  cleanupSpinRoundInteractions,
  createSpinInvite,
  respondToSpinInvite,
  createSpinFriendRequest,
  respondToSpinFriendRequest,
} = require("../services/friendService");

const LOG_PREFIX = "[SPIN_ROOM]";
const MAX_SPIN_STAKE = 1000;
const JWT_SECRET = process.env.JWT_SECRET;
const INACTIVE_SPIN_STATUSES = new Set(["resolved", "paid", "cancelled"]);

// ── In-memory state ────────────────────────────────────────────────────────
// activeSpinRounds: Map<roundId, RoundState>
const activeSpinRounds = new Map();

// playerToRound: Map<userId, roundId> — prevents double-joining
const playerToRound = new Map();

function getUserSpinRound(userId) {
  if (!userId) return null;
  const uid = String(userId);
  const candidateIds = [
    playerToRound.get(uid),
    playerToRound.get(`${uid}:1`),
    playerToRound.get(`${uid}:2`),
  ].filter(Boolean);

  for (const rid of candidateIds) {
    const round = activeSpinRounds.get(rid);
    if (
      round &&
      !INACTIVE_SPIN_STATUSES.has(round.status) &&
      Array.isArray(round.players) &&
      round.players.some((p) => !p.isBot && String(p.userId) === uid)
    ) {
      return round;
    }
  }

  for (const round of activeSpinRounds.values()) {
    if (!round || INACTIVE_SPIN_STATUSES.has(round.status)) continue;
    if (Array.isArray(round.players) && round.players.some((p) => !p.isBot && String(p.userId) === uid)) {
      return round;
    }
  }
  return null;
}

function isPlayerInSpin(userId) {
  return Boolean(getUserSpinRound(userId));
}

function isUserInSpinRound(userId, roundId) {
  if (!userId || !roundId) return false;
  const uid = String(userId);
  const round = activeSpinRounds.get(String(roundId));
  if (!round || INACTIVE_SPIN_STATUSES.has(round.status)) return false;
  return Array.isArray(round.players) && round.players.some((p) => !p.isBot && String(p.userId) === uid);
}

registerActiveGameProviders({
  getSpinActiveRound: getUserSpinRound,
  isUserInCurrentSpinRound: isUserInSpinRound,
});

// ── Round state shape ──────────────────────────────────────────────────────
// {
//   id: string (UUID),
//   configId: number,
//   betAmount: number,
//   maxPlayers: number,
//   houseCutPercent: number,
//   roomName: string,
//   status: 'waiting' | 'locked' | 'spinning' | 'resolved' | 'paid',
//   players: [{ userId, username, isBot, seatIndex, bonusUsed, avatar }],
//   winningSlice: number | null,
//   winnerId: string | null,
//   winnerName: string | null,
//   prizeAmount: number,
//   countdown: number,
//   countdownInterval: NodeJS.Timeout | null,
//   botCancelFn: (() => void) | null,
//   createdAt: Date,
// }

// ── Config cache (refreshed from DB on demand) ─────────────────────────────
let _configCache = null;
let _configCacheTs = 0;
const CONFIG_CACHE_TTL = 30_000; // 30s



async function getSpinConfigs() {
  const now = Date.now();
  if (_configCache && (now - _configCacheTs) < CONFIG_CACHE_TTL) {
    const entryAmount = await getGlobalSetting(SETTING_KEYS.SPIN_5P_ENTRY_AMOUNT, 100);
    _configCache = _configCache.map(c => {
      if (c.id === 1) return { ...c, bet_amount: entryAmount };
      return c;
    });
    return _configCache;
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, name, bet_amount, max_players, house_cut_percent, is_active
       FROM spin_room_configs WHERE is_active = true ORDER BY id ASC`
    );
    const entryAmount = await getGlobalSetting(SETTING_KEYS.SPIN_5P_ENTRY_AMOUNT, 100);
    const updatedRows = rows.map(c => {
      if (c.id === 1) return { ...c, bet_amount: entryAmount };
      return c;
    });
    _configCache = updatedRows;
    _configCacheTs = now;
    return updatedRows;
  } catch (err) {
    console.error(`${LOG_PREFIX} Failed to load configs:`, err.message);
    return _configCache || [];
  }
}

// ── Find or create a waiting round for a given config ──────────────────────
function findWaitingRound(configId, isRealPlayer = true) {
  for (const [id, round] of activeSpinRounds) {
    if (round.configId === configId && round.status === "waiting") {
      const botCount = round.players.filter(p => p.isBot).length;
      // Real players can join if room has open seats OR if there are bots that can be evicted
      if (round.players.length < round.maxPlayers || (isRealPlayer && botCount > 0)) {
        return round;
      }
    }
  }
  return null;
}

function createRound(config) {
  const isRail = config.id === 2;
  const round = {
    id: uuidv4(),
    configId: config.id,
    mode: isRail ? "RAIL" : "5_PLAYER",
    betAmount: isRail ? 0 : Number(config.bet_amount),
    maxPlayers: isRail ? 9999 : (config.max_players || 5),
    houseCutPercent: Number(config.house_cut_percent || 20),
    roomName: isRail ? "Rail Spin" : "5-Player Spin",
    status: "waiting",
    players: [],
    winningSlice: null,
    winnerId: null,
    winnerName: null,
    prizeAmount: 0,
    countdown: isRail ? 120 : 0, // 120s (2 min) countdown for Rail
    countdownInterval: null,
    botCancelFn: null,
    createdAt: new Date(),
  };
  activeSpinRounds.set(round.id, round);
  return round;
}

// ── JWT verification (same as game.js) ─────────────────────────────────────
function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
}

// ── Broadcast helpers ──────────────────────────────────────────────────────
function broadcastToRound(io, round, event, payload) {
  io.to(`spin:${round.id}`).emit(event, payload);
}

function broadcastRoomUpdate(io, round) {
  if (!round || !round.id) return;
  const state = buildRoomState(round);
  broadcastToRound(io, round, "spin:room_state", state);
}

function buildRoomState(round) {
  const pot = round.players.reduce((sum, p) => sum + Number(p.stake), 0);
  return {
    roundId: round.id,
    configId: round.configId,
    mode: round.mode,
    betAmount: round.betAmount,
    maxPlayers: round.maxPlayers,
    roomName: round.roomName,
    status: round.status,
    countdown: round.countdown,
    players: round.players.map(p => ({
      userId: p.userId,
      username: p.username,
      seatIndex: p.seatIndex,
      avatar: p.avatar || null,
      isBot: p.isBot,
      stake: Number(p.stake),
    })),
    pot,
  };
}

// ── Last 15s Bot Scheduler for Real Spin (Rail) ──────────────────────────
function scheduleLast15sRailBots(io, round) {
  if (round.last15sBotTriggered) return;
  round.last15sBotTriggered = true;

  const currentCount = round.players.length;
  const neededBots = Math.max(0, 5 - currentCount);
  if (neededBots <= 0) return;

  console.log(`${LOG_PREFIX} Rail last-15s window: current players=${currentCount}, scheduling ${neededBots} bots`);

  // Stagger needed bots within the remaining 13 seconds
  const step = 12000 / neededBots;
  for (let i = 0; i < neededBots; i++) {
    const delay = Math.round((i * step) + 1000 + (Math.random() * (step * 0.5)));
    setTimeout(async () => {
      if (round.status !== "waiting" || round.players.length >= 5) return;
      try {
        const excludeIds = round.players.map(p => p.userId);
        const bot = await getBot(excludeIds);
        const botStake = 10 + Math.floor(Math.random() * 11); // Random stake 10-20 ETB
        await addPlayerToRound(io, round, {
          userId: bot.id,
          username: bot.username,
          isBot: true,
          avatar: null,
          stake: botStake,
        });
      } catch (err) {
        console.error(`${LOG_PREFIX} Rail last-15s bot error:`, err.message);
      }
    }, delay);
  }
}

// ── Countdown & auto-lock ──────────────────────────────────────────────────
function startCountdown(io, round) {
  if (round.countdownInterval) return; // already running

  round.countdownInterval = setInterval(() => {
    round.countdown -= 1;

    broadcastToRound(io, round, "spin:countdown", { secondsLeft: round.countdown });

    // In Real Spin (RAIL) mode, tick the 4-window house scheduler
    if (round.mode === "RAIL" && round.houseScheduler && round.status === "waiting") {
      const elapsed = Math.max(0, 120 - round.countdown);
      round.houseScheduler.tickSecond(elapsed);
    }

    // Trigger last-15s bot fill in Rail mode so solo rooms reach lock & spin
    if (round.mode === "RAIL" && round.countdown <= 15 && round.status === "waiting") {
      scheduleLast15sRailBots(io, round);
    }

    if (round.countdown <= 0) {
      clearInterval(round.countdownInterval);
      round.countdownInterval = null;

      // Cancel pending bots
      if (round.botCancelFn) {
        round.botCancelFn();
        round.botCancelFn = null;
      }
      if (round.houseScheduler) {
        round.houseScheduler.cancelAll("lock_reached");
      }

      const finishAndLock = async () => {
        const realPlayersCount = round.players.filter(p => !p.isBot).length;
        if (realPlayersCount === 0) {
          // Empty room — cancel cleanly without adding bots
          return cancelRound(io, round);
        }

        if (round.mode === "RAIL") {
          // Real Spin: lock and spin if at least 1 real player is present and at least 2 players in room
          if (realPlayersCount >= 1 && round.players.length >= 2) {
            await lockRound(io, round);
          } else {
            console.log(`${LOG_PREFIX} Real Spin lock reached with < 2 players: cancelling and refunding.`);
            cancelRound(io, round);
          }
        } else {
          // 5-player room: lock and spin when full
          if (round.players.length >= 2) {
            await lockRound(io, round);
          } else {
            cancelRound(io, round);
          }
        }
      };

      finishAndLock().catch((err) => {
        console.error(`${LOG_PREFIX} finishAndLock error for round=${round.id}:`, err?.message || err);
        cancelRound(io, round);
      });
    }
  }, 1000);
}

// ── Lock round (determine outcome) ────────────────────────────────────────
async function lockRound(io, round) {
  if (round.status !== "waiting") return;

  round.status = "locked";
  
  const pot = round.players.reduce((sum, p) => sum + Number(p.stake), 0);
  
  // ★ SERVER-AUTHORITATIVE OUTCOME ★
  // Determine winner with weighted stakes for RAIL mode
  let winnerIndex = 0;
  if (round.mode === "5_PLAYER") {
    winnerIndex = crypto.randomInt(0, round.players.length);
  } else {
    // Weighted stake probability selection
    const rand = Math.random() * pot;
    let accum = 0;
    for (let i = 0; i < round.players.length; i++) {
      accum += Number(round.players[i].stake);
      if (rand < accum) {
        winnerIndex = i;
        break;
      }
    }
  }

  round.winningSlice = winnerIndex;
  const winner = round.players[winnerIndex];
  round.winnerId = winner.userId;
  round.winnerName = winner.username;

  // Calculate prize
  const { prize } = calculateSpinPrize(pot, round.houseCutPercent);
  round.prizeAmount = prize;

  console.log(
    `${LOG_PREFIX} LOCKED round=${round.id} mode=${round.mode} players=${round.players.length} ` +
    `winner=${winner.username}(slot=${round.winningSlice}) pot=${pot} prize=${prize}`
  );

  // Persist to DB
  try {
    await pool.query(
      `UPDATE spin_rounds SET status = 'locked', winning_slice = $1, winner_user_id = $2,
       pot_amount = $3, prize_amount = $4, players = $5::jsonb, locked_at = NOW()
       WHERE id = $6::uuid`,
      [round.winningSlice, winner.isBot ? null : winner.userId, pot, prize, JSON.stringify(round.players), round.id]
    );
  } catch (err) {
    console.error(`${LOG_PREFIX} DB lock update failed:`, err.message);
  }

  // Broadcast locked state
  broadcastToRound(io, round, "spin:locked", {
    roundId: round.id,
    players: round.players.map(p => ({
      userId: p.userId,
      username: p.username,
      seatIndex: p.seatIndex,
      avatar: p.avatar || null,
      stake: Number(p.stake),
    })),
    pot,
  });

  // Start spin after 3-second readiness countdown (3000ms)
  setTimeout(() => startSpin(io, round), 3000);
}

// ── Spin phase ─────────────────────────────────────────────────────────────
function startSpin(io, round) {
  if (round.status !== "locked") return;

  round.status = "spinning";
  const spinDuration = 5000; // 5 seconds of animation

  // Broadcast spin start with the winning slice
  // Client uses this to calculate the final rotation angle
  broadcastToRound(io, round, "spin:start", {
    roundId: round.id,
    winningSlice: round.winningSlice,
    winnerId: round.winnerId,
    spinDuration,
    playerCount: round.players.length,
    players: round.players.map(p => ({
      userId: p.userId,
      username: p.username,
      seatIndex: p.seatIndex,
      avatar: p.avatar || null,
      isBot: p.isBot,
      stake: Number(p.stake),
    })),
  });

  console.log(`${LOG_PREFIX} SPINNING round=${round.id} duration=${spinDuration}ms`);

  // Wait for animation to finish, then resolve
  setTimeout(async () => {
    try {
      await resolveRound(io, round);
    } catch (err) {
      console.error(`${LOG_PREFIX} resolveRound error for round=${round.id}:`, err.message);
      round.status = "resolved";
      cleanupRound(round);
    }
  }, spinDuration + 500);

  // Fallback watchdog: If round remains in spinning after 12s, force resolve
  setTimeout(async () => {
    if (round && round.status === "spinning") {
      console.warn(`${LOG_PREFIX} Watchdog: round=${round.id} still in spinning status after 12s. Forcing resolution.`);
      try {
        await resolveRound(io, round);
      } catch (err) {
        console.error(`${LOG_PREFIX} Watchdog force-resolve error:`, err.message);
        round.status = "resolved";
        cleanupRound(round);
      }
    }
  }, 12000);
}

// ── Resolve & Payout ───────────────────────────────────────────────────────
async function resolveRound(io, round) {
  if (round.status !== "spinning") return;

  round.status = "resolved";

  // Broadcast result
  broadcastToRound(io, round, "spin:result", {
    roundId: round.id,
    winnerId: round.winnerId,
    winnerName: round.winnerName,
    winningSlice: round.winningSlice,
    prizeAmount: round.prizeAmount,
  });

  console.log(`${LOG_PREFIX} RESOLVED round=${round.id} winner=${round.winnerName} prize=${round.prizeAmount}`);

  // Payout
  try {
    const winner = round.players[round.winningSlice] || round.players[0];
    if (winner && winner.userId) {
      await creditWinnings({
        userId: winner.userId,
        prizeAmount: round.prizeAmount,
        bonusUsed: winner.bonusUsed || 0,
        roundId: round.id,
        isBot: !!winner.isBot,
      });

      round.status = "paid";

      // Update DB
      await pool.query(
        `UPDATE spin_rounds SET status = 'paid', resolved_at = NOW() WHERE id = $1::uuid`,
        [round.id]
      );

      // Emit global win event & create user in-app notification
      if (!winner.isBot) {
        io.emit("global_win", {
          username: winner.username,
          amount: round.prizeAmount,
          timestamp: Date.now(),
          game_type: "SPIN",
        });

        await pool.query(
          `INSERT INTO notifications (user_id, type, title, message, meta)
           VALUES ($1, 'spin_win', $2, $3, $4::jsonb)`,
          [
            winner.userId,
            '🎯 Spin Victory!',
            `Congratulations ${winner.username}! You won ${Number(round.prizeAmount).toLocaleString()} ETB in Spin Wheel (${round.mode === 'RAIL' ? 'Real Spin' : '5-Player'})!`,
            JSON.stringify({ roundId: round.id, prizeAmount: round.prizeAmount, mode: round.mode })
          ]
        ).catch(err => console.error('[NOTIFICATIONS] Spin win notification error:', err.message));
      }
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} Payout failed for round=${round.id}:`, err.message);
  }

  // Payout & Cleanup / Rematch
  if (round.mode === "5_PLAYER") {
    initiateSpinRematch(io, round);
  } else {
    setTimeout(() => cleanupRound(round), 5000);
  }
}

// ── 5-Player Spin Rematch Subsystem ───────────────────────────────────────
const spinRematches = new Map();

function initiateSpinRematch(io, round) {
  const realPlayers = round.players.filter(p => !p.isBot);
  if (realPlayers.length === 0) {
    setTimeout(() => cleanupRound(round), 5000);
    return;
  }

  const rematchState = {
    originalRoundId: round.id,
    configId: round.configId,
    betAmount: 100,
    acceptedUsers: new Map(),
    totalRealPlayers: realPlayers.length,
    timer: null,
  };

  spinRematches.set(round.id, rematchState);

  broadcastToRound(io, round, "spin:rematch_available", {
    originalRoundId: round.id,
    timeoutMs: 15000,
    betAmount: 100,
  });

  rematchState.timer = setTimeout(() => {
    finalizeSpinRematch(io, round.id);
  }, 15000);
}

async function finalizeSpinRematch(io, originalRoundId) {
  const rematchState = spinRematches.get(originalRoundId);
  if (!rematchState) return;

  clearTimeout(rematchState.timer);
  spinRematches.delete(originalRoundId);

  const originalRound = activeSpinRounds.get(originalRoundId);
  const acceptedList = Array.from(rematchState.acceptedUsers.values());

  if (acceptedList.length === 0) {
    if (originalRound) cleanupRound(originalRound);
    return;
  }

  // Create new round for rematch
  const configs = await getSpinConfigs();
  const config = configs.find(c => c.id === 1) || { id: 1, bet_amount: 100, max_players: 5, house_cut_percent: 20 };
  const newRound = createRound(config);

  try {
    await pool.query(
      `INSERT INTO spin_rounds (id, config_id, status, players, created_at)
       VALUES ($1::uuid, $2, 'waiting', '[]'::jsonb, NOW())`,
      [newRound.id, config.id]
    );
  } catch (err) {
    console.error(`${LOG_PREFIX} DB round insert failed for rematch:`, err.message);
  }

  // Add each accepted player to the new round
  for (const p of acceptedList) {
    try {
      await addPlayerToRound(io, newRound, {
        userId: p.userId,
        username: p.username,
        isBot: false,
        avatar: p.avatar,
        stake: 100,
      });

      if (p.socket) {
        p.socket.leave(`spin:${originalRoundId}`);
        p.socket.join(`spin:${newRound.id}`);
        p.socket.data = { ...(p.socket.data || {}), spinRoundId: newRound.id, userId: p.userId };
        p.socket.emit("spin:rematch_started", {
          newRoundId: newRound.id,
          data: buildRoomState(newRound),
        });
      }
    } catch (err) {
      console.error(`${LOG_PREFIX} Failed to add player ${p.username} to rematch round:`, err.message);
    }
  }

  // Start bot fill scheduler for remaining seats in 5_PLAYER mode if needed
  const fivepBotsEnabled = await getGlobalSetting(SETTING_KEYS.SPIN_5P_BOTS_ENABLED, true);
  if (fivepBotsEnabled && newRound.status === "waiting" && newRound.players.length < newRound.maxPlayers) {
    // Slower staggered delays so real players can join first
    const botDelays = [
      12000 + Math.random() * 6000,   // Bot 1: 12-18s
      26000 + Math.random() * 10000,  // Bot 2: 26-36s
      44000 + Math.random() * 12000,  // Bot 3: 44-56s
      62000 + Math.random() * 14000,  // Bot 4: 62-76s
    ];

    newRound.botCancelFn = scheduleBotFill({
      maxBots: 4,
      currentPlayerCount: newRound.players.length,
      maxPlayers: newRound.maxPlayers,
      staggerDelaysMs: botDelays,
      onBotJoin: async (bot) => {
        if (newRound.status !== "waiting" || newRound.players.length >= newRound.maxPlayers) return;
        try {
          await addPlayerToRound(io, newRound, {
            userId: bot.id,
            username: bot.username,
            isBot: true,
            avatar: null,
            stake: 100,
          });
        } catch (err) {
          console.error(`${LOG_PREFIX} Rematch 5-Player Bot join failed:`, err.message);
        }
      },
    });
  }

  if (originalRound) cleanupRound(originalRound);
}

// ── Cancel round (not enough players or admin force-cancel) ────────────────
async function cancelRound(io, round, force = false) {
  if (!round || INACTIVE_SPIN_STATUSES.has(round.status)) return;
  if (!force && round.status !== "waiting") return;

  round.status = "cancelled";
  if (round.countdownInterval) {
    clearInterval(round.countdownInterval);
    round.countdownInterval = null;
  }
  if (round.botCancelFn) {
    round.botCancelFn();
    round.botCancelFn = null;
  }
  if (round.houseScheduler) {
    round.houseScheduler.cancelAll("round_cancelled");
  }

  console.log(`${LOG_PREFIX} CANCELLED round=${round.id} (only ${round.players.length} players)`);

  // Refund all real players their specific wagers
  for (const player of round.players) {
    if (player.refunded) continue;
    player.refunded = true;
    try {
      await refundWager({
        userId: player.userId,
        amount: player.stake,
        bonusUsed: player.bonusUsed || 0,
        roundId: round.id,
        isBot: player.isBot,
      });
    } catch (err) {
      console.error(`${LOG_PREFIX} Refund failed for user=${player.userId}:`, err.message);
    }
    playerToRound.delete(`${player.userId}:${round.configId}`);
    playerToRound.delete(player.userId);
  }

  broadcastToRound(io, round, "spin:cancelled", {
    roundId: round.id,
    reason: "Not enough players",
  });

  // Update DB
  try {
    await pool.query(
      `UPDATE spin_rounds SET status = 'cancelled', resolved_at = NOW() WHERE id = $1::uuid`,
      [round.id]
    );
  } catch (err) {
    console.error(`${LOG_PREFIX} DB cancel update failed:`, err.message);
  }

  cleanupRound(round);
}

// ── Cleanup ────────────────────────────────────────────────────────────────
function cleanupRound(round) {
  // Remove player→round mappings
  for (const player of round.players) {
    const key = `${player.userId}:${round.configId}`;
    if (playerToRound.get(key) === round.id) {
      playerToRound.delete(key);
    }
    if (playerToRound.get(player.userId) === round.id) {
      playerToRound.delete(player.userId);
    }
  }
  if (round.watchdogTimer) {
    clearTimeout(round.watchdogTimer);
    round.watchdogTimer = null;
  }
  activeSpinRounds.delete(round.id);
  cleanupSpinRoundInteractions(round.id);
  console.log(`${LOG_PREFIX} Cleaned up round=${round.id}`);
}

// ── Add player to round (with debit) ───────────────────────────────────────
async function addPlayerToRound(io, round, { userId, username, isBot, avatar, stake }) {
  if (round.status !== "waiting") {
    throw new Error("ROUND_NOT_WAITING");
  }
  if (round.players.some(p => p.userId === userId)) {
    // Already seated — return their seat (idempotent, prevents race condition crashes)
    const existing = round.players.find(p => p.userId === userId);
    console.log(`${LOG_PREFIX} Player ${username} already in round=${round.id} seat=${existing.seatIndex} (idempotent)`);
    return { seatIndex: existing.seatIndex, alreadySeated: true };
  }

  // If room is full but a real player is joining, evict a bot to make room
  if (round.players.length >= round.maxPlayers) {
    if (!isBot) {
      let botIdx = -1;
      for (let i = round.players.length - 1; i >= 0; i--) {
        if (round.players[i].isBot) {
          botIdx = i;
          break;
        }
      }
      if (botIdx !== -1) {
        const evictedBot = round.players.splice(botIdx, 1)[0];
        console.log(`${LOG_PREFIX} Evicted newest bot ${evictedBot.username} to make room for real player ${username}`);
        round.players.forEach((p, i) => { p.seatIndex = i; });
        broadcastToRound(io, round, "spin:player_left", {
          roundId: round.id,
          userId: evictedBot.userId,
          currentPlayers: round.players.length,
        });
      } else {
        throw new Error("ROUND_FULL");
      }
    } else {
      throw new Error("ROUND_FULL");
    }
  }

  const finalStake = round.mode === "5_PLAYER" ? round.betAmount : Number(stake);
  if (isNaN(finalStake) || finalStake <= 0) {
    throw new Error("INVALID_STAKE");
  }

  const seatIndex = round.players.length;

  // Debit wager (inside a transaction for real players)
  let bonusUsed = 0;
  if (!isBot) {
    const { pool: pgPool } = require("../db/index");
    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");
      const result = await debitWager(client, {
        userId,
        amount: finalStake,
        roundId: round.id,
        isBot: false,
      });
      bonusUsed = result.bonusUsed;

      // Record bet in DB
      await client.query(
        `INSERT INTO spin_bets (id, round_id, user_id, amount, is_bot, seat_index)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, $4, $5)`,
        [round.id, userId, finalStake, false, seatIndex]
      );

      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw err;
    } finally {
      client.release();
    }
  } else {
    // Bot — just record the bet, no real debit
    try {
      await pool.query(
        `INSERT INTO spin_bets (id, round_id, user_id, amount, is_bot, seat_index)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, $4, $5)`,
        [round.id, userId, finalStake, true, seatIndex]
      );
    } catch (err) {
      console.error(`${LOG_PREFIX} Bot bet record failed:`, err.message);
    }
  }

  const player = { userId, username, isBot, seatIndex, bonusUsed, avatar, stake: finalStake };
  round.players.push(player);

  if (!isBot) {
    playerToRound.set(`${userId}:${round.configId}`, round.id);
    playerToRound.set(userId, round.id);
  }

  // Broadcast player joined
  broadcastToRound(io, round, "spin:player_joined", {
    roundId: round.id,
    userId,
    username,
    seatIndex,
    avatar,
    stake: finalStake,
    currentPlayers: round.players.length,
    maxPlayers: round.maxPlayers,
  });
  broadcastRoomUpdate(io, round);

  console.log(`${LOG_PREFIX} Player joined: ${username}${isBot ? ' (BOT)' : ''} seat=${seatIndex} stake=${finalStake} round=${round.id} (${round.players.length}/${round.maxPlayers})`);

  // If 5_PLAYER room is full, start a short visible "get ready" countdown instead
  // of locking instantly — an instant lock mid-timer felt like the wheel randomly
  // started spinning on its own (user report: "suddenly starts again at ~1 minute").
  if (round.mode === "5_PLAYER" && round.players.length >= round.maxPlayers) {
    if (round.botCancelFn) {
      round.botCancelFn();
      round.botCancelFn = null;
    }
    if (round.countdownInterval) {
      clearInterval(round.countdownInterval);
      round.countdownInterval = null;
    }
    round.countdown = 5;
    startCountdown(io, round);
  }

  return { seatIndex, roundId: round.id };
}

function ensureSocketUserRoom(socket, userId) {
  if (!socket || !userId) return;
  const uid = String(userId);
  socket.data = { ...(socket.data || {}), userId: uid };
  try {
    socket.join?.(`user:${uid}`);
  } catch {}
}

function isTargetUserOnline(io, targetUserId) {
  const uid = String(targetUserId);
  try {
    const { isUserOnline } = require("./game");
    if (isUserOnline(uid)) return true;
  } catch {}
  const room = io?.sockets?.adapter?.rooms?.get(`user:${uid}`);
  if (room && room.size > 0) return true;
  if (io?.sockets?.sockets) {
    for (const s of io.sockets.sockets.values()) {
      if (s && !s.disconnected && String(s.data?.userId) === uid) return true;
    }
  }
  return false;
}

function emitToSpinUser(io, targetUserId, event, payload) {
  const uid = String(targetUserId);
  const roomName = `user:${uid}`;
  try {
    const { userSockets } = require("./game");
    const sids = userSockets?.get(uid);
    if (sids && io?.sockets?.sockets) {
      for (const sid of sids) {
        const s = io.sockets.sockets.get(sid);
        if (s) {
          try { s.join?.(roomName); } catch {}
        }
      }
    }
  } catch {}

  if (io && typeof io.to === "function") {
    io.to(roomName).emit(event, payload);
    return;
  }

  try {
    const { emitToUserEvent } = require("./game");
    emitToUserEvent?.(uid, event, payload);
  } catch {}
}

function resolveSocketAuthUser(socket, data) {
  const authToken =
    data?.token ||
    socket.handshake?.auth?.token ||
    socket.handshake?.query?.token;

  if (authToken) {
    try {
      const decoded = verifyToken(authToken);
      const userId = decoded?.sub || decoded?.userId || decoded?.id;
      if (!userId) return null;
      const uid = String(userId);
      ensureSocketUserRoom(socket, uid);
      return { userId: uid, decoded };
    } catch {
      return null;
    }
  }

  if (socket.data?.userId) {
    const uid = String(socket.data.userId);
    ensureSocketUserRoom(socket, uid);
    return { userId: uid, decoded: {} };
  }

  return null;
}

// ══════════════════════════════════════════════════════════════════════════════
// ██  SOCKET.IO SETUP
// ══════════════════════════════════════════════════════════════════════════════
function setupSpinSocket(io) {
  console.log(`${LOG_PREFIX} Spin socket handlers registered.`);

  // Background sweeper for stuck spin rounds (runs every 60s)
  setInterval(() => {
    const now = Date.now();
    for (const [id, round] of activeSpinRounds.entries()) {
      const ageMs = now - new Date(round.createdAt).getTime();
      // If round is completed/paid/resolved or stuck in locked/spinning for > 2 minutes, clean up
      if ((round.status === "paid" || round.status === "resolved" || round.status === "cancelled") && ageMs > 15_000) {
        cleanupRound(round);
      } else if ((round.status === "locked" || round.status === "spinning") && ageMs > 120_000) {
        console.warn(`${LOG_PREFIX} Force cleaning stuck round=${id} status=${round.status}`);
        resolveRound(io, round).catch(err => {
          console.error(`${LOG_PREFIX} Sweeper resolveRound failed:`, err.message);
          cleanupRound(round);
        });
      } else if (round.status === "waiting" && round.players.length === 0 && ageMs > 300_000) {
        cleanupRound(round);
      }
    }
  }, 60_000);

  io.on("connection", (socket) => {
    // Ensure socket joins personal user room on connect when handshake token is provided
    try {
      const handshakeToken = socket.handshake?.auth?.token || socket.handshake?.query?.token;
      if (handshakeToken) {
        const decoded = verifyToken(handshakeToken);
        const uid = decoded?.sub || decoded?.userId || decoded?.id;
        if (uid) ensureSocketUserRoom(socket, uid);
      }
    } catch {}

    // ── spin:join ──────────────────────────────────────────────────────
    socket.on("spin:join", async (data, ack) => {
      try {
        const { mode, token, stake, roundId: requestedRoundId } = data || {};
        if (!token || !mode) {
          return ack?.({ ok: false, error: "Missing mode or token" });
        }

        // Verify JWT
        let decoded;
        try {
          decoded = verifyToken(token);
        } catch {
          return ack?.({ ok: false, error: "AUTH_FAILED" });
        }

        const rawUserId = decoded.sub || decoded.userId || decoded.id;
        if (!rawUserId) return ack?.({ ok: false, error: "AUTH_FAILED" });
        const userId = String(rawUserId);
        ensureSocketUserRoom(socket, userId);

        // Check ban status before joining or staking
        const banState = await getUserBanState(userId);
        if (banState.banned) {
          return ack?.({
            ok: false,
            error: "ACCOUNT_BANNED",
            ban_type: banState.ban_type,
            banned_until: banState.banned_until,
          });
        }

        // Check if Spin game is globally enabled
        const isEnabled = await getGlobalSetting(SETTING_KEYS.SPIN_GAME_ENABLED, true);
        if (!isEnabled) {
          return ack?.({ ok: false, error: "SPIN_GAME_DISABLED" });
        }

        // Resolve Config first
        const configs = await getSpinConfigs();
        const config = configs.find(c => c.name === mode || (mode === "5_PLAYER" && c.id === 1) || (mode === "RAIL" && c.id === 2));
        if (!config) {
          return ack?.({ ok: false, error: "INVALID_ROOM" });
        }

        // Check if player is already in an active spin round for THIS mode/config
        const playerKey = `${userId}:${config.id}`;
        if (playerToRound.has(playerKey)) {
          const existingRoundId = playerToRound.get(playerKey);
          const existingRound = activeSpinRounds.get(existingRoundId);
          if (existingRound && !INACTIVE_SPIN_STATUSES.has(existingRound.status)) {
            // Reconnect to existing round
            socket.join(`spin:${existingRoundId}`);
            socket.data = { ...(socket.data || {}), spinRoundId: existingRoundId, userId };
            return ack?.({ ok: true, reconnect: true, data: buildRoomState(existingRound) });
          }
          // Stale mapping — clean up
          playerToRound.delete(playerKey);
          if (playerToRound.get(userId) === existingRoundId) {
            playerToRound.delete(userId);
          }
        }

        // Unified active-game guard across Spin, XO, and RPS
        const activeGame = await getUserActiveGame(userId);
        if (activeGame.inGame) {
          if (activeGame.gameType === "spin") {
            const currentSpin = activeSpinRounds.get(activeGame.roomId);
            if (currentSpin && currentSpin.configId === config.id && !INACTIVE_SPIN_STATUSES.has(currentSpin.status)) {
              socket.join(`spin:${currentSpin.id}`);
              socket.data = { ...(socket.data || {}), spinRoundId: currentSpin.id, userId };
              return ack?.({ ok: true, reconnect: true, data: buildRoomState(currentSpin) });
            }
            return ack?.({
              ok: false,
              error: "ALREADY_IN_SPIN_ROUND",
              message: "You are already in an active Spin round",
            });
          }
          return ack?.({
            ok: false,
            error: "ALREADY_IN_GAME",
            message: `You are already in an active ${String(activeGame.gameType || "game").toUpperCase()} game`,
          });
        }

        // Maintenance / matchmaking feature lock check (admins & maintenance bypass)
        const spinMmAccess = await checkGameplayFeatureAccess(userId, SETTING_KEYS.FEATURE_MATCHMAKING, decoded?.role || socket.data?.role);
        if (!spinMmAccess.allowed) {
          return ack?.({ ok: false, error: spinMmAccess.code, message: spinMmAccess.message });
        }

        // Check Granular 3-Switch Spin Locks
        const spinLockAll = await getGlobalSetting(SETTING_KEYS.SPIN_LOCK_ALL, false);
        const spinLockRail = await getGlobalSetting(SETTING_KEYS.SPIN_LOCK_RAIL, false);
        const spinLock5p = await getGlobalSetting(SETTING_KEYS.SPIN_LOCK_5P, false);

        if (spinLockAll === true || spinLockAll === 'true') {
          return ack?.({ ok: false, error: "SPIN_LOCKED", message: "Spin game rooms are currently locked for maintenance." });
        }
        if (mode === "RAIL" && (spinLockRail === true || spinLockRail === 'true')) {
          return ack?.({ ok: false, error: "SPIN_LOCKED", message: "Real Spin (Rail) mode is currently locked for maintenance." });
        }
        if (mode === "5_PLAYER" && (spinLock5p === true || spinLock5p === 'true')) {
          return ack?.({ ok: false, error: "SPIN_LOCKED", message: "5-Player Spin mode is currently locked for maintenance." });
        }

        // Get user info
        const userRes = await pool.query(
          `SELECT id, username, avatar FROM users WHERE id = $1::uuid`,
          [userId]
        );
        if (userRes.rowCount === 0) {
          return ack?.({ ok: false, error: "USER_NOT_FOUND" });
        }
        const user = userRes.rows[0];

        // Find invited round first if provided, otherwise waiting round
        let round = null;
        if (requestedRoundId) {
          const invitedRound = activeSpinRounds.get(String(requestedRoundId));
          if (invitedRound && invitedRound.configId === config.id && invitedRound.status === "waiting") {
            round = invitedRound;
          }
        }
        if (!round) {
          round = findWaitingRound(config.id);
        }
        if (!round) {
          round = createRound(config);
          
          // Persist round to DB
          try {
            await pool.query(
              `INSERT INTO spin_rounds (id, config_id, status, players, created_at)
               VALUES ($1::uuid, $2, 'waiting', '[]'::jsonb, NOW())`,
              [round.id, config.id]
            );
          } catch (err) {
            console.error(`${LOG_PREFIX} DB round insert failed:`, err.message);
          }
        }

        // Enforce hard 1,000 ETB maximum joining stake server-side
        const requestedStake = Number(stake || 0);
        if (isNaN(requestedStake) || requestedStake <= 0 || requestedStake > MAX_SPIN_STAKE) {
          return ack?.({
            ok: false,
            error: requestedStake > MAX_SPIN_STAKE ? "STAKE_LIMIT_EXCEEDED" : "INVALID_STAKE",
            message: requestedStake > MAX_SPIN_STAKE
              ? `Maximum spin stake is ${MAX_SPIN_STAKE} ETB.`
              : "Invalid stake amount.",
          });
        }

        // Join socket room
        socket.join(`spin:${round.id}`);
        socket.data = { ...(socket.data || {}), spinRoundId: round.id, userId };

        // Add player
        const result = await addPlayerToRound(io, round, {
          userId,
          username: user.username || "Player",
          isBot: false,
          avatar: user.avatar || null,
          stake: requestedStake,
        });

        // Manage bot scheduling
        const railBotsEnabled = await getGlobalSetting(SETTING_KEYS.SPIN_RAIL_BOTS_ENABLED, true);
        const fivepBotsEnabled = await getGlobalSetting(SETTING_KEYS.SPIN_5P_BOTS_ENABLED, true);

        const realUsersCount = round.players.filter(p => !p.isBot).length;
        const currentBotsCount = round.players.filter(p => p.isBot).length;
        const botsNeeded = Math.max(0, 5 - realUsersCount - currentBotsCount);

        if (round.status === "waiting" && realUsersCount >= 1) {
          if (round.mode === "RAIL") {
            // Real Spin (Rail): 4-window house bot scheduler
            // Window 1: 1:59-1:30 (1-30s), Window 2: 1:29-1:00 (31-60s), Window 3: 0:59-0:30 (61-90s), Window 4: 0:29-0:02 (91-118s), Lock: 0:00
            if (railBotsEnabled) {
              if (!round.houseScheduler) {
                round.houseScheduler = createRealHouseScheduler(round, {
                  onBotSpawn: async (botPlayer) => {
                    if (round.status !== "waiting") return;
                    try {
                      const excludeIds = round.players.map(p => p.userId);
                      const b = await getBot(excludeIds);
                      await addPlayerToRound(io, round, {
                        userId: b.id,
                        username: b.username,
                        isBot: true,
                        isHouse: true,
                        avatar: null,
                        stake: botPlayer.stake,
                        window: botPlayer.window,
                        second: botPlayer.second,
                      });
                    } catch (err) {
                      console.error(`${LOG_PREFIX} Real Spin window bot spawn error:`, err.message);
                    }
                  },
                  onRoundCancel: (reason) => {
                    console.log(`${LOG_PREFIX} Real Spin round cancelled by scheduler: ${reason}`);
                    cancelRound(io, round);
                  },
                });
              }

              // Real player arrived: notify scheduler (cancels window's bot if 2+ real players exist before bot second)
              round.houseScheduler.onPlayerJoined({
                userId,
                username: user.username || "Player",
                isBot: false,
                stake: Number(stake || 0),
              });
            }

            // Start 120s timer if not running
            if (!round.countdownInterval) {
              round.countdown = 120;
              startCountdown(io, round);
            }
          } else if (round.mode === "5_PLAYER") {
            const fivepBotsEnabled = await getGlobalSetting(SETTING_KEYS.SPIN_5P_BOTS_ENABLED, true);
            if (round.players.length >= round.maxPlayers) {
              // 5 seats full: start short 5-second countdown to lock
              if (!round.countdownInterval) {
                round.countdown = 5;
                startCountdown(io, round);
              }
            } else if (fivepBotsEnabled && !round.botCancelFn && round.status === "waiting") {
              // Slow staggered bot joins so real players get plenty of time to enter first
              const needed = round.maxPlayers - round.players.length;
              const botDelays = [
                12000 + Math.random() * 6000,   // Bot 1: 12-18s
                26000 + Math.random() * 10000,  // Bot 2: 26-36s
                44000 + Math.random() * 12000,  // Bot 3: 44-56s
                62000 + Math.random() * 14000,  // Bot 4: 62-76s
              ];
              round.botCancelFn = scheduleBotFill({
                maxBots: needed,
                currentPlayerCount: round.players.length,
                maxPlayers: round.maxPlayers,
                staggerDelaysMs: botDelays,
                onBotJoin: async (bot) => {
                  if (round.status !== "waiting" || round.players.length >= round.maxPlayers) return;
                  try {
                    await addPlayerToRound(io, round, {
                      userId: bot.id,
                      username: bot.username,
                      isBot: true,
                      avatar: null,
                      stake: round.betAmount || 100,
                    });
                    if (round.players.length >= round.maxPlayers && !round.countdownInterval) {
                      round.countdown = 5;
                      startCountdown(io, round);
                    }
                  } catch (err) {
                    console.error(`${LOG_PREFIX} 5-Player Bot join failed:`, err.message);
                  }
                },
              });
            }
          }
        }

        // Send full state to the joining player
        ack?.({ ok: true, data: buildRoomState(round), seatIndex: result.seatIndex });

      } catch (err) {
        console.error(`${LOG_PREFIX} spin:join error:`, err);
        const errorMsg = err.message === "INSUFFICIENT_BALANCE" ? "INSUFFICIENT_BALANCE" :
                         err.message === "ALREADY_IN_ROUND" ? "ALREADY_IN_ROUND" :
                         err.message === "ROUND_FULL" ? "ROUND_FULL" :
                         err.message === "INVALID_STAKE" ? "INVALID_STAKE" :
                         "JOIN_FAILED";
        ack?.({ ok: false, error: errorMsg });
      }
    });

    // ── spin:add_stake ──────────────────────────────────────────────────
    socket.on("spin:add_stake", async (data, ack) => {
      try {
        const { amount, token, roundId: clientRoundId } = data || {};
        if (!token) return ack?.({ ok: false, error: "AUTH_FAILED" });

        let decoded;
        try { decoded = verifyToken(token); } catch { return ack?.({ ok: false, error: "AUTH_FAILED" }); }

        const userId = decoded.sub || decoded.userId || decoded.id;
        const stakeBan = await getUserBanState(userId);
        if (stakeBan.banned) {
          return ack?.({ ok: false, error: "ACCOUNT_BANNED" });
        }
        let roundId = clientRoundId || socket.data?.spinRoundId;
        if (!roundId && playerToRound.has(userId)) {
          roundId = playerToRound.get(userId);
        }
        if (!roundId) return ack?.({ ok: false, error: "NOT_IN_ROUND" });

        const round = activeSpinRounds.get(roundId);
        if (!round) return ack?.({ ok: false, error: "ROUND_NOT_FOUND" });

        if (round.status !== "waiting") {
          return ack?.({ ok: false, error: "ROUND_LOCKED" });
        }

        // Lock period constraint: cannot add stake if countdown is less than or equal to 3 seconds
        if (round.countdown !== undefined && round.countdown <= 3) {
          return ack?.({ ok: false, error: "ROUND_LOCKED" });
        }

        const stakeAdd = Number(amount);
        if (isNaN(stakeAdd) || stakeAdd <= 0) {
          return ack?.({ ok: false, error: "INVALID_STAKE" });
        }

        // Find the player in round.players
        const player = round.players.find(p => p.userId === userId);
        if (!player) return ack?.({ ok: false, error: "PLAYER_NOT_IN_ROUND" });

        // Enforce hard 1,000 ETB total stake cap per player per round
        if (Number(player.stake || 0) + stakeAdd > MAX_SPIN_STAKE) {
          return ack?.({
            ok: false,
            error: "STAKE_LIMIT_EXCEEDED",
            message: `Maximum total stake in Spin is ${MAX_SPIN_STAKE} ETB.`,
          });
        }

        // Debit the additional wager
        const { pool: pgPool } = require("../db/index");
        const client = await pgPool.connect();
        try {
          await client.query("BEGIN");
          
          const debitResult = await debitWager(client, {
            userId,
            amount: stakeAdd,
            roundId: round.id,
            isBot: false,
          });

          // Accumulate the bonus used
          player.bonusUsed = Number(player.bonusUsed || 0) + Number(debitResult.bonusUsed || 0);

          // Update the existing bet in spin_bets
          await client.query(
            `UPDATE spin_bets 
             SET amount = amount + $1 
             WHERE round_id = $2::uuid AND user_id = $3::uuid`,
            [stakeAdd, round.id, userId]
          );

          await client.query("COMMIT");
        } catch (err) {
          try { await client.query("ROLLBACK"); } catch {}
          throw err;
        } finally {
          client.release();
        }

        // Update memory state
        player.stake = Number(player.stake || 0) + stakeAdd;
        round.pot = round.players.reduce((sum, p) => sum + Number(p.stake || 0), 0);

        // Broadcast stake increase to everyone in the room
        broadcastToRound(io, round, "spin:stake_updated", {
          roundId: round.id,
          userId,
          newStake: player.stake,
          pot: round.pot,
        });

        console.log(`${LOG_PREFIX} Player ${player.username} added ${stakeAdd} stake. Total stake: ${player.stake}. Round: ${round.id}. Pot: ${round.pot}`);

        ack?.({ ok: true, newStake: player.stake, pot: round.pot });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:add_stake error:`, err.message);
        const errorMsg = err.message === "INSUFFICIENT_BALANCE" ? "INSUFFICIENT_BALANCE" : "STAKE_ADD_FAILED";
        ack?.({ ok: false, error: errorMsg });
      }
    });

    // ── spin:leave ─────────────────────────────────────────────────────
    socket.on("spin:leave", async (data, ack) => {
      try {
        const { roundId, token } = data || {};
        if (!token) return ack?.({ ok: false, error: "AUTH_FAILED" });

        let decoded;
        try { decoded = verifyToken(token); } catch { return ack?.({ ok: false, error: "AUTH_FAILED" }); }

        const userId = decoded.sub || decoded.userId || decoded.id;
        let round = activeSpinRounds.get(roundId);

        // Fallback lookup via playerToRound mapping
        if (!round && playerToRound.has(userId)) {
          const userRoundId = playerToRound.get(userId);
          round = activeSpinRounds.get(userRoundId);
        }

        if (!round) {
          playerToRound.delete(userId);
          playerToRound.delete(`${userId}:1`);
          playerToRound.delete(`${userId}:2`);
          return ack?.({ ok: true });
        }

        const playerIdx = round.players.findIndex(p => String(p.userId) === String(userId) && !p.isBot);
        if (playerIdx === -1) {
          playerToRound.delete(`${userId}:${round.configId}`);
          playerToRound.delete(userId);
          return ack?.({ ok: true });
        }

        const player = round.players[playerIdx];

        // If round is already locked, spinning, resolved, or paid: do not splice players array or refund,
        // because outcome and winning slice index are already fixed. Just detach user.
        if (round.status !== "waiting" && round.status !== "pre_countdown") {
          playerToRound.delete(`${userId}:${round.configId}`);
          playerToRound.delete(userId);
          socket.leave(`spin:${round.id}`);
          console.log(`${LOG_PREFIX} User ${userId} detached from in-progress/completed round ${round.id} (status: ${round.status})`);
          return ack?.({ ok: true });
        }

        // Rule: If countdown is in final 1 minute (<= 60s in Rail mode), leave is disabled
        if (round.mode === "RAIL" && round.countdown !== undefined && round.countdown > 0 && round.countdown <= 60) {
          return ack?.({ ok: false, error: "CANNOT_LEAVE_DURING_FINAL_MINUTE" });
        }

        // Refund if leaving while waiting
        if (!player.refunded) {
          player.refunded = true;
          await refundWager({
            userId,
            amount: player.stake,
            bonusUsed: player.bonusUsed || 0,
            roundId: round.id,
            isBot: false,
          }).catch(err => console.error(`${LOG_PREFIX} Refund on leave error:`, err.message));
        }

        // Remove from round
        round.players.splice(playerIdx, 1);
        // Re-index seat numbers
        round.players.forEach((p, i) => { p.seatIndex = i; });

        playerToRound.delete(`${userId}:${round.configId}`);
        playerToRound.delete(userId);
        socket.leave(`spin:${round.id}`);

        broadcastRoomUpdate(io, round);
        broadcastToRound(io, round, "spin:player_left", {
          roundId: round.id,
          userId,
          currentPlayers: round.players.length,
        });

        if (round.mode === "RAIL" && round.houseScheduler) {
          round.houseScheduler.onPlayerLeft({ userId });
        }

        // If no real players left, cancel the round
        const realPlayers = round.players.filter(p => !p.isBot);
        if (realPlayers.length === 0) {
          cancelRound(io, round);
        }

        console.log(`${LOG_PREFIX} User ${userId} successfully left round ${round.id}`);
        ack?.({ ok: true });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:leave error:`, err.message);
        ack?.({ ok: false, error: "LEAVE_FAILED" });
      }
    });

    // ── Handle socket disconnect for spin rooms ──────────────────────────
    socket.on("disconnect", async () => {
      try {
        const userId = socket.data?.userId;
        const roundId = socket.data?.spinRoundId || (userId ? (playerToRound.get(`${userId}:1`) || playerToRound.get(`${userId}:2`) || playerToRound.get(userId)) : null);
        if (!roundId) return;

        const round = activeSpinRounds.get(roundId);
        if (!round) return;

        if (round.status === "waiting" || round.status === "pre_countdown") {
          const pIdx = round.players.findIndex(p => p.userId === userId && !p.isBot);
          if (pIdx !== -1) {
            const player = round.players[pIdx];
            if (!player.refunded) {
              player.refunded = true;
              await refundWager({
                userId,
                amount: player.stake,
                bonusUsed: player.bonusUsed || 0,
                roundId: round.id,
                isBot: false,
              }).catch(err => console.error(`${LOG_PREFIX} Refund on disconnect error:`, err.message));
            }

            round.players.splice(pIdx, 1);
            round.players.forEach((p, i) => { p.seatIndex = i; });
            if (userId) {
              playerToRound.delete(`${userId}:${round.configId}`);
              playerToRound.delete(userId);
            }

            broadcastRoomUpdate(io, round);
            broadcastToRound(io, round, "spin:player_left", {
              roundId: round.id,
              userId,
              currentPlayers: round.players.length,
            });

            if (round.mode === "RAIL" && round.houseScheduler) {
              round.houseScheduler.onPlayerLeft({ userId });
            }

            const realPlayers = round.players.filter(p => !p.isBot);
            if (realPlayers.length === 0) {
              cancelRound(io, round);
            }
          }
        }
      } catch (err) {
        console.error(`${LOG_PREFIX} disconnect error:`, err.message);
      }
    });

    // ── spin:rematch_vote ──────────────────────────────────────────────
    socket.on("spin:rematch_vote", async (data, ack) => {
      try {
        const { roundId, accept, token } = data || {};
        if (!token) return ack?.({ ok: false, error: "AUTH_FAILED" });
        let decoded;
        try { decoded = verifyToken(token); } catch { return ack?.({ ok: false, error: "AUTH_FAILED" }); }
        const userId = decoded.sub || decoded.userId || decoded.id;
        if (!userId) return ack?.({ ok: false, error: "AUTH_FAILED" });

        const rematchState = spinRematches.get(roundId);
        if (!rematchState) return ack?.({ ok: false, error: "REMATCH_EXPIRED" });

        if (accept) {
          const walletRes = await pool.query(
            `SELECT (available_balance + bonus_balance) AS total FROM wallets WHERE user_id = $1::uuid`,
            [userId]
          );
          const totalBalance = Number(walletRes.rows[0]?.total || 0);
          if (totalBalance < 100) {
            return ack?.({ ok: false, error: "INSUFFICIENT_BALANCE" });
          }

          const userRes = await pool.query(`SELECT username, avatar FROM users WHERE id = $1::uuid`, [userId]);
          const userObj = userRes.rows[0] || { username: "Player" };

          rematchState.acceptedUsers.set(userId, {
            userId,
            username: userObj.username,
            avatar: userObj.avatar,
            socket,
          });
        } else {
          rematchState.acceptedUsers.delete(userId);
        }

        broadcastToRound(io, { id: roundId }, "spin:rematch_status", {
          originalRoundId: roundId,
          acceptedCount: rematchState.acceptedUsers.size,
        });

        ack?.({ ok: true, acceptedCount: rematchState.acceptedUsers.size });

        if (rematchState.acceptedUsers.size >= rematchState.totalRealPlayers) {
          finalizeSpinRematch(io, roundId);
        }
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:rematch_vote error:`, err.message);
        ack?.({ ok: false, error: "VOTE_FAILED" });
      }
    });

    // ── spin:get_rooms ─────────────────────────────────────────────────
    socket.on("spin:get_rooms", async (data, ack) => {
      try {
        const configs = await getSpinConfigs();

        const rooms = configs.map(config => {
          // Count active waiting rounds for this config
          let currentPlayers = 0;
          let activeRoundId = null;
          for (const [id, round] of activeSpinRounds) {
            if (round.configId === config.id && round.status === "waiting") {
              currentPlayers = round.players.length;
              activeRoundId = id;
              break;
            }
          }

          return {
            id: config.id,
            name: config.name,
            betAmount: Number(config.bet_amount),
            maxPlayers: config.max_players || 5,
            houseCutPercent: Number(config.house_cut_percent || 20),
            currentPlayers,
            activeRoundId,
            estimatedPrize: calculateSpinPrize(
              Number(config.bet_amount) * (config.max_players || 5),
              Number(config.house_cut_percent || 20)
            ).prize,
          };
        });

        ack?.({ ok: true, data: rooms });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:get_rooms error:`, err.message);
        ack?.({ ok: false, error: "LOAD_FAILED" });
      }
    });

    // ── Handle voice chat relay ─────────────────────────────────────────
    socket.on("spin:voice_chunk", (data) => {
      if (!data || !data.chunk) return;
      const userId = socket.data?.userId || data?.userId;
      let roundId = socket.data?.spinRoundId || data?.roundId;
      if (!userId) return;
      if (!roundId && playerToRound.has(userId)) {
        roundId = playerToRound.get(userId);
      }
      if (!roundId) return;

      // Broadcast voice chunk to other players in the room
      socket.to(`spin:${roundId}`).emit("spin:voice_chunk", {
        userId,
        chunk: data.chunk, // ArrayBuffer or base64 audio data
      });
    });

    // ── Handle host voice moderation ────────────────────────────────────
    socket.on("spin:mute_player", async (data, ack) => {
      const userId = socket.data?.userId;
      let roundId = socket.data?.spinRoundId || data?.roundId;
      if (!userId) return ack?.({ ok: false, error: "UNAUTHORIZED" });
      if (!roundId && playerToRound.has(userId)) {
        roundId = playerToRound.get(userId);
      }
      if (!roundId) return ack?.({ ok: false, error: "UNAUTHORIZED" });

      const round = activeSpinRounds.get(roundId);
      if (!round) return ack?.({ ok: false, error: "ROOM_NOT_FOUND" });

      // Host is the first player who joined
      const host = round.players[0];
      if (!host || String(host.userId) !== String(userId)) {
        return ack?.({ ok: false, error: "NOT_HOST" });
      }

      const { targetUserId, muted } = data || {};
      if (!targetUserId) return ack?.({ ok: false, error: "INVALID_TARGET" });

      // Find target player
      const targetPlayer = round.players.find(p => String(p.userId) === String(targetUserId));
      if (!targetPlayer) return ack?.({ ok: false, error: "PLAYER_NOT_IN_ROOM" });
      if (targetPlayer.isBot) return ack?.({ ok: false, error: "CANNOT_MUTE_BOT" });

      // Broadcast to room
      io.to(`spin:${roundId}`).emit("spin:player_muted", {
        userId: targetUserId,
        muted,
        mutedBy: userId,
      });

      ack?.({ ok: true });
    });

    // ── spin:mic_toggle ────────────────────────────────────────────────
    socket.on("spin:mic_toggle", (data) => {
      try {
        const userId = socket.data?.userId || data?.userId;
        let roundId = socket.data?.spinRoundId || data?.roundId;
        if (!userId) return;
        if (!roundId && playerToRound.has(userId)) {
          roundId = playerToRound.get(userId);
        }
        if (!roundId) return;
        const round = activeSpinRounds.get(roundId);
        if (!round) return;
        const muted = !!data?.muted;
        broadcastToRound(io, round, "spin:player_mic_state", { userId, muted });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:mic_toggle error:`, err.message);
      }
    });

    // ── spin:get_state (re-sync on tab return or visibility change) ──
    socket.on("spin:get_state", async (data, ack) => {
      try {
        const { roundId } = data || {};
        if (!roundId) {
          // If no roundId provided, find the currently active RAIL round
          for (const [id, r] of activeSpinRounds) {
            if (r.mode === "RAIL" && (r.status === "waiting" || r.status === "locked" || r.status === "spinning")) {
              return ack?.({ ok: true, data: buildRoomState(r) });
            }
          }
          return ack?.({ ok: false, error: "MISSING_ROUND_ID" });
        }
        let round = activeSpinRounds.get(roundId);
        if (!round) {
          // Check DB to see if round resolved or ended while user was on another tab
          try {
            const dbRes = await pool.query(
              `SELECT sr.id, sr.config_id, sr.status, sr.winning_slice, sr.winner_user_id,
                      sr.pot_amount, sr.prize_amount, sr.players, src.name AS config_name
               FROM spin_rounds sr
               LEFT JOIN spin_room_configs src ON sr.config_id = src.id
               WHERE sr.id = $1::uuid`,
              [roundId]
            );
            if (dbRes.rows.length > 0) {
              const row = dbRes.rows[0];
              const isRailRow = row.config_id === 2 || String(row.config_name || "").toUpperCase().includes("RAIL");
              const players = Array.isArray(row.players) ? row.players : (typeof row.players === "string" ? JSON.parse(row.players) : []);
              const winnerUser = players.find(p => String(p.userId) === String(row.winner_user_id));
              return ack?.({
                ok: true,
                data: {
                  roundId: row.id,
                  status: (row.status === "locked" || row.status === "paid") ? "resolved" : row.status,
                  winningSlice: row.winning_slice,
                  winnerId: row.winner_user_id,
                  winnerName: winnerUser?.username || "Winner",
                  prizeAmount: Number(row.prize_amount || row.pot_amount || 0),
                  pot: Number(row.pot_amount || 0),
                  players,
                  mode: isRailRow ? "RAIL" : "5_PLAYER",
                  countdown: 0,
                }
              });
            }
          } catch (dbErr) {
            console.error(`${LOG_PREFIX} spin:get_state db query error:`, dbErr.message);
          }

          return ack?.({ ok: false, error: "ROUND_NOT_FOUND" });
        }
        ack?.({ ok: true, data: buildRoomState(round) });
      } catch (err) {
        ack?.({ ok: false, error: err.message });
      }
    });

    // ── spin:invite_friend ──────────────────────────────────────────────
    socket.on("spin:invite_friend", async (data, ack) => {
      try {
        const authUser = resolveSocketAuthUser(socket, data);
        if (!authUser) return ack?.({ ok: false, error: "AUTH_FAILED", message: "Authentication failed" });
        const { userId: senderId, decoded } = authUser;
        const senderBan = await getUserBanState(senderId);
        if (senderBan.banned) {
          return ack?.({ ok: false, error: "ACCOUNT_BANNED", message: "Your account is banned." });
        }
        const spinFmAccess = await checkGameplayFeatureAccess(senderId, "feature_friend_match", decoded?.role);
        if (!spinFmAccess.allowed) {
          return ack?.({ ok: false, error: spinFmAccess.code, message: spinFmAccess.message });
        }

        const { targetUserId, mode, entryAmount, roundId } = data || {};
        if (!targetUserId) return ack?.({ ok: false, error: "MISSING_TARGET", message: "Target user is required" });

        const targetUidStr = String(targetUserId);
        if (senderId === targetUidStr) {
          return ack?.({ ok: false, error: "CANNOT_INVITE_SELF", message: "You cannot invite yourself" });
        }

        if (!isTargetUserOnline(io, targetUidStr)) {
          return ack?.({ ok: false, error: "TARGET_OFFLINE", message: "User is currently offline" });
        }

        const activeRound = getUserSpinRound(senderId);
        const effectiveRoundId = String(roundId || socket.data?.spinRoundId || activeRound?.id || `lobby:${senderId}`);

        const inviteResult = await createSpinInvite({
          senderId,
          targetUserId: targetUidStr,
          roundId: effectiveRoundId,
          mode: mode || activeRound?.mode || "5_PLAYER",
          entryAmount: Number(entryAmount) || activeRound?.betAmount || 100,
        });

        if (!inviteResult.ok) {
          return ack?.(inviteResult);
        }

        // Fetch sender info
        const senderRes = await pool
          .query(`SELECT username, display_name FROM users WHERE id = $1`, [senderId])
          .catch(() => ({ rows: [] }));
        const senderName =
          senderRes.rows[0]?.display_name ||
          senderRes.rows[0]?.username ||
          decoded?.username ||
          "A Friend";

        // Emit invite to target user's personal room
        emitToSpinUser(io, targetUidStr, "spin:invite_received", {
          inviteId: inviteResult.invite.inviteId,
          roundId: inviteResult.invite.roundId,
          fromUserId: senderId,
          fromUsername: senderName,
          mode: inviteResult.invite.mode,
          entryAmount: inviteResult.invite.entryAmount,
          timestamp: Date.now(),
        });

        ack?.({
          ok: true,
          targetUserId: targetUidStr,
          data: {
            inviteId: inviteResult.invite.inviteId,
            roundId: inviteResult.invite.roundId,
            targetUserId: targetUidStr,
          },
        });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:invite_friend error:`, err.message);
        ack?.({ ok: false, error: "INVITE_FAILED", message: err.message });
      }
    });

    // ── spin:invite_response (+ legacy aliases spin:invite_accept / spin:invite_decline) ──
    async function handleInviteResponse(socket, data, ack, forcedAccepted = null) {
      try {
        const authUser = resolveSocketAuthUser(socket, data);
        if (!authUser) return ack?.({ ok: false, error: "AUTH_FAILED", message: "Authentication failed" });
        const { userId: responderId, decoded } = authUser;

        const isAccepted = forcedAccepted !== null ? forcedAccepted : data?.accepted;
        if (typeof isAccepted !== "boolean") {
          return ack?.({ ok: false, error: "INVALID_ACCEPTED", message: "accepted boolean is required" });
        }
        if (isAccepted) {
          const responderBan = await getUserBanState(responderId);
          if (responderBan.banned) {
            return ack?.({ ok: false, error: "ACCOUNT_BANNED", message: "Your account is banned." });
          }
        }

        // Legacy spin:invite_accept / spin:invite_decline pass inviter ID in targetUserId
        const senderId =
          data?.senderId ||
          data?.fromUserId ||
          (forcedAccepted !== null ? data?.targetUserId : undefined);

        const result = respondToSpinInvite({
          inviteId: data?.inviteId,
          roundId: data?.roundId,
          senderId,
          responderId,
          accepted: isAccepted,
        });

        if (!result.ok) {
          return ack?.(result);
        }

        const responderRes = await pool
          .query(`SELECT username, display_name FROM users WHERE id = $1`, [responderId])
          .catch(() => ({ rows: [] }));
        const byUsername =
          responderRes.rows[0]?.display_name ||
          responderRes.rows[0]?.username ||
          decoded?.username ||
          data?.fromUsername ||
          "Player";

        if (result.accepted) {
          emitToSpinUser(io, result.invite.senderId, "spin:invite_accepted", {
            inviteId: result.invite.inviteId,
            roundId: result.invite.roundId,
            targetUserId: responderId,
            byUsername,
          });
        } else {
          emitToSpinUser(io, result.invite.senderId, "spin:invite_declined", {
            inviteId: result.invite.inviteId,
            roundId: result.invite.roundId,
            targetUserId: responderId,
            byUsername,
            rejectionCount: result.rejectionCount,
            blocked: result.blocked,
          });
        }

        ack?.({
          ok: true,
          accepted: result.accepted,
          inviteId: result.invite.inviteId,
          roundId: result.invite.roundId,
          rejectionCount: result.rejectionCount,
          blocked: result.blocked,
        });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:invite_response error:`, err.message);
        ack?.({ ok: false, error: "INVITE_RESPONSE_FAILED", message: err.message });
      }
    }

    socket.on("spin:invite_response", (data, ack) => handleInviteResponse(socket, data, ack, null));
    socket.on("spin:invite_accept", (data, ack) => handleInviteResponse(socket, data, ack, true));
    socket.on("spin:invite_decline", (data, ack) => handleInviteResponse(socket, data, ack, false));

    // ── spin:friend_request ─────────────────────────────────────────────
    socket.on("spin:friend_request", async (data, ack) => {
      try {
        const authUser = resolveSocketAuthUser(socket, data);
        if (!authUser) return ack?.({ ok: false, error: "AUTH_FAILED", message: "Authentication failed" });
        const { userId: senderId, decoded } = authUser;

        const { targetUserId, roundId } = data || {};
        if (!targetUserId) return ack?.({ ok: false, error: "MISSING_TARGET", message: "Target user is required" });

        const targetUidStr = String(targetUserId);
        if (senderId === targetUidStr) {
          return ack?.({ ok: false, error: "CANNOT_ADD_SELF", message: "Cannot add yourself as a friend" });
        }

        if (!isTargetUserOnline(io, targetUidStr)) {
          return ack?.({ ok: false, error: "TARGET_OFFLINE", message: "User is currently offline" });
        }

        const activeRound = getUserSpinRound(senderId);
        const effectiveRoundId = String(roundId || socket.data?.spinRoundId || activeRound?.id || `lobby:${senderId}`);

        const reqResult = await createSpinFriendRequest({
          senderId,
          targetUserId: targetUidStr,
          roundId: effectiveRoundId,
        });

        if (!reqResult.ok) {
          return ack?.(reqResult);
        }

        const senderRes = await pool
          .query(`SELECT username, display_name FROM users WHERE id = $1`, [senderId])
          .catch(() => ({ rows: [] }));
        const senderName =
          senderRes.rows[0]?.display_name ||
          senderRes.rows[0]?.username ||
          decoded?.username ||
          "Player";

        emitToSpinUser(io, targetUidStr, "spin:friend_request_received", {
          requestId: reqResult.request.requestId,
          roundId: reqResult.request.roundId,
          fromUserId: senderId,
          fromUsername: senderName,
          timestamp: Date.now(),
        });

        ack?.({
          ok: true,
          request: reqResult.request,
          data: {
            requestId: reqResult.request.requestId,
            roundId: reqResult.request.roundId,
            targetUserId: targetUidStr,
          },
        });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:friend_request error:`, err.message);
        ack?.({ ok: false, error: "FRIEND_REQUEST_FAILED", message: err.message });
      }
    });

    // ── spin:friend_request_response ────────────────────────────────────
    socket.on("spin:friend_request_response", async (data, ack) => {
      try {
        const authUser = resolveSocketAuthUser(socket, data);
        if (!authUser) return ack?.({ ok: false, error: "AUTH_FAILED", message: "Authentication failed" });
        const { userId: responderId, decoded } = authUser;

        const rawAccepted = data?.accepted !== undefined ? data.accepted : data?.accept;
        if (typeof rawAccepted !== "boolean") {
          return ack?.({ ok: false, error: "INVALID_ACCEPTED", message: "accepted boolean is required" });
        }

        const result = await respondToSpinFriendRequest({
          requestId: data?.requestId,
          roundId: data?.roundId,
          senderId: data?.senderId || data?.fromUserId,
          responderId,
          accepted: rawAccepted,
        });

        if (!result.ok) {
          return ack?.(result);
        }

        const responderRes = await pool
          .query(`SELECT username, display_name FROM users WHERE id = $1`, [responderId])
          .catch(() => ({ rows: [] }));
        const byUsername =
          responderRes.rows[0]?.display_name ||
          responderRes.rows[0]?.username ||
          decoded?.username ||
          "Player";

        if (result.accepted) {
          emitToSpinUser(io, result.request.senderId, "spin:friend_request_accepted", {
            requestId: result.request.requestId,
            roundId: result.request.roundId,
            targetUserId: responderId,
            byUsername,
          });
        } else {
          emitToSpinUser(io, result.request.senderId, "spin:friend_request_declined", {
            requestId: result.request.requestId,
            roundId: result.request.roundId,
            targetUserId: responderId,
            byUsername,
            rejectionCount: result.rejectionCount,
            blocked: result.blocked,
          });
        }

        ack?.({
          ok: true,
          accepted: result.accepted,
          requestId: result.request.requestId,
          roundId: result.request.roundId,
          rejectionCount: result.rejectionCount,
          blocked: result.blocked,
        });
      } catch (err) {
        console.error(`${LOG_PREFIX} spin:friend_request_response error:`, err.message);
        ack?.({ ok: false, error: "FRIEND_REQUEST_RESPONSE_FAILED", message: err.message });
      }
    });
  });
}

module.exports = {
  setupSpinSocket,
  activeSpinRounds,
  playerToRound,
  getSpinConfigs,
  getUserSpinRound,
  isPlayerInSpin,
  isUserInSpinRound,
  cancelRound,
};
