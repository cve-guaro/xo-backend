// src/socket/spinBot.js
// ────────────────────────────────────────────────────────────────────────────
// Dynamic Bot Subsystem for Spin Rooms — fills empty seats with realistic players.
// Bots NEVER take a seat if a real player is waiting.
// Each bot joins at most 2 games per calendar day (UTC) so the pool rotates cleanly.
// ────────────────────────────────────────────────────────────────────────────
const { v4: uuidv4 } = require("uuid");
const { pool, redis } = require("../db/index");

const LOG_PREFIX = "[SPIN_BOT]";
const MAX_BOT_GAMES_PER_DAY = 2;
const DAILY_KEY_TTL_SEC = 48 * 60 * 60;

// In-memory fallback counter keyed by `${YYYY-MM-DD}:${botId}`
const _dailyPlayCounts = new Map();

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function pruneOldMemoryCounts() {
  const today = todayKey();
  if (_dailyPlayCounts.size > 5000) {
    for (const k of _dailyPlayCounts.keys()) {
      if (!k.startsWith(today)) _dailyPlayCounts.delete(k);
    }
  }
}

async function getBotDailyCount(botId) {
  const key = `bot_daily:${todayKey()}:${botId}`;
  const memKey = `${todayKey()}:${botId}`;
  const memVal = _dailyPlayCounts.get(memKey) || 0;
  try {
    if (redis && redis.status === "ready") {
      const raw = await redis.get(key);
      const redisVal = raw ? parseInt(raw, 10) || 0 : 0;
      return Math.max(memVal, redisVal);
    }
  } catch {}
  return memVal;
}

async function recordBotGame(botId) {
  if (!botId) return;
  pruneOldMemoryCounts();
  const dateStr = todayKey();
  const memKey = `${dateStr}:${botId}`;
  const next = (_dailyPlayCounts.get(memKey) || 0) + 1;
  _dailyPlayCounts.set(memKey, next);
  try {
    if (redis && redis.status === "ready") {
      const key = `bot_daily:${dateStr}:${botId}`;
      const val = await redis.incr(key);
      if (val === 1) await redis.expire(key, DAILY_KEY_TTL_SEC);
    }
  } catch {}
}

// ── Realistic Ethiopian First & Last Name Pool (expanded) ──
const ETHIOPIAN_FIRST_NAMES = [
  "Yonas", "Selam", "Nardos", "Biniam", "Kaleb", "Hana", "Mekdes", "Dawit",
  "Fitsum", "Rediet", "Samri", "Nahom", "Betty", "Meklit", "Robel", "Sara",
  "Yohannes", "Liya", "Abel", "Mimi", "Naod", "Bethel", "Hermon", "Tsion",
  "Sami", "Kidus", "Feven", "Elias", "Natnael", "Rahel", "Dagim", "Samuel",
  "Winta", "Amanuel", "Kenean", "Estifanos", "Tsehay", "Helen", "Daniel",
  "Kebede", "Biniyam", "Nebiyu", "Abiy", "Tegene", "Genet", "Mesfin", "Eyob",
  "Biruk", "Bruk", "Tewodros", "Alem", "Solomon", "Yared", "Eleni", "Beza",
  "Henok", "Getnet", "Abebe", "Zewdu", "Ashenafi", "Mulugeta", "Fikru",
  "Girma", "Tadesse", "Haile", "Gashaw", "Kassahun", "Mekonnen", "Tesfaye",
  "Alemu", "Dereje", "Mamo", "Berhanu", "Fasil", "Aynalem", "Tigist",
  "Hirut", "Kalkidan", "Eden", "Mahlet", "Ruth", "Meron", "Saron", "Soliana",
  "Tsedey", "Lydia", "Eyerus", "Beti", "Blen", "Senait", "Almaz", "Tizita",
  "Mulu", "Chala", "Tolosa", "Desta", "Bekele", "Lema", "Geda", "Kuma",
  "Bulti", "Gemechu", "Feyisa", "Nega", "Sileshi", "Melkamu", "Tsegaye",
  "Tariku", "Addis", "Abdu", "Hassan", "Moha", "Amin", "Yusuf", "Ibrahim",
  "Seid", "Hussen", "Ahmed", "Nasir", "Jemal", "Kedir", "Umer", "Mekuria",
  "Anteneh", "Asefa", "Beshah", "Dagmawi", "Ephrem", "Fikadu", "Habtamu",
  "Kiros", "Mintesinot", "Natty", "Oliyad", "Paulos", "Surafel", "Tamirat",
  "Yonatan", "Zelalem", "Miki", "Beka", "Nati", "Roba", "Tola", "Wonde",
];

const ETHIOPIAN_LAST_INITIALS = [
  "A", "B", "D", "E", "F", "G", "H", "K", "L", "M", "N", "S", "T", "W", "Y", "Z",
];

const ETHIOPIAN_FATHER_NAMES = [
  "abebe", "kebede", "tadesse", "alemu", "tesfaye", "bekele", "girma", "haile",
  "mekonnen", "desta", "negash", "chala", "seid", "ahmed", "getachew", "fisseha",
  "solomon", "daniel", "yosef", "berhanu", "worku", "belay", "lemma", "tsegaye",
];

const CASUAL_STANDALONE_USERNAMES = [
  "yonas_addis", "selamawit_b", "nardos_k", "biniam_g", "kaleb_t", "hana_m",
  "mekdes_s", "dawit_a", "fitsum_w", "rediet_n", "samrawit_d", "nahom_z",
  "betelhem_y", "meklit_s", "robel_h", "sara_k", "yohannes_b", "liya_m",
  "abel_d", "mimi_t", "naod_a", "hermon_g", "tsion_s", "kidus_n",
  "feven_m", "elias_k", "natnael_t", "rahel_b", "dagim_h", "samuel_d",
  "winta_g", "amanuel_w", "kenean_a", "estifanos_t", "helen_b", "eyob_k",
  "biruk_s", "tewodros_m", "yared_d", "eleni_t", "beza_a", "henok_g",
  "tigist_m", "meron_k", "kalkidan_b", "mahlet_s", "saron_d", "blen_a",
  "gemechu_t", "chala_b", "habtamu_k", "surafel_m", "yonatan_s", "zelalem_g",
];

// Exported list kept for backend username-collision checks
const BOT_NAMES = CASUAL_STANDALONE_USERNAMES;
const ETHIOPIAN_NAMES = BOT_NAMES;

let _dbBotCache = null;

/**
 * Generates a realistic, natural Ethiopian username (no fake/bot prefixes).
 */
function generateCandidateUsername() {
  const r = Math.random();
  const first = ETHIOPIAN_FIRST_NAMES[Math.floor(Math.random() * ETHIOPIAN_FIRST_NAMES.length)];

  if (r < 0.25) {
    // Lowercase firstname + father name fragment (e.g. dawit.girma, selam_t)
    const last = ETHIOPIAN_FATHER_NAMES[Math.floor(Math.random() * ETHIOPIAN_FATHER_NAMES.length)];
    const sep = Math.random() < 0.5 ? "_" : "";
    return `${first.toLowerCase()}${sep}${last.slice(0, Math.random() < 0.5 ? 1 : last.length)}`.slice(0, 20);
  }
  if (r < 0.60) {
    // Firstname + realistic birth year/two digits (e.g. Yonas94, Hana02, Dawit27)
    const num = Math.random() < 0.5
      ? (1992 + Math.floor(Math.random() * 14)) % 100
      : Math.floor(Math.random() * 90) + 10;
    const pad = num < 10 ? `0${num}` : `${num}`;
    return `${first}${pad}`;
  }
  if (r < 0.85) {
    // Firstname + underscore or dot + initial (e.g. Selam_B, Biniam.M)
    const letter = ETHIOPIAN_LAST_INITIALS[Math.floor(Math.random() * ETHIOPIAN_LAST_INITIALS.length)];
    const sep = Math.random() < 0.7 ? "_" : ".";
    return `${first}${sep}${letter}`;
  }
  // Casual standalone with optional small suffix
  const base = CASUAL_STANDALONE_USERNAMES[Math.floor(Math.random() * CASUAL_STANDALONE_USERNAMES.length)];
  const suffix = Math.random() < 0.45 ? `${Math.floor(Math.random() * 90) + 10}` : "";
  return `${base}${suffix}`.slice(0, 20);
}

async function loadDbBots() {
  try {
    const { rows } = await pool.query(
      `SELECT id::text, username FROM users WHERE is_bot = true ORDER BY username ASC`
    );
    if (rows.length > 0) {
      _dbBotCache = rows;
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} Failed to load DB bots:`, err.message);
  }
}

/**
 * Creates and saves a new unique bot in the DB with uniqueness collision check.
 */
async function createNewUniqueBot(excludeUsernames = []) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const candidateName = generateCandidateUsername();
    if (!candidateName || candidateName.length < 3) continue;
    if (excludeUsernames.includes(candidateName.toLowerCase())) continue;

    const checkRes = await pool.query(
      `SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
      [candidateName]
    );
    if (checkRes.rows.length > 0) continue;

    const botNum = `BOT_${candidateName}_${Math.floor(Math.random() * 900 + 100)}`;
    const insertRes = await pool.query(
      `INSERT INTO users (username, number, is_bot)
       VALUES ($1, $2, true)
       ON CONFLICT (username) DO UPDATE SET is_bot = true
       RETURNING id::text, username`,
      [candidateName, botNum]
    );

    const botId = insertRes.rows[0]?.id;
    if (botId) {
      await pool.query(
        `INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
        [botId]
      );
      const newBot = { id: botId, username: candidateName };
      if (_dbBotCache) _dbBotCache.push(newBot);
      else _dbBotCache = [newBot];
      return newBot;
    }
  }

  // Realistic fallback without "Player_" branding
  const first = ETHIOPIAN_FIRST_NAMES[Math.floor(Math.random() * ETHIOPIAN_FIRST_NAMES.length)];
  const fallbackName = `${first}${Math.floor(Math.random() * 899) + 100}`;
  const fallbackRes = await pool.query(
    `INSERT INTO users (username, number, is_bot) VALUES ($1, $2, true) ON CONFLICT (username) DO UPDATE SET is_bot = true RETURNING id::text, username`,
    [fallbackName, `BOT_${fallbackName}_${Date.now().toString().slice(-4)}`]
  );
  const bot = { id: fallbackRes.rows[0]?.id || uuidv4(), username: fallbackName };
  if (_dbBotCache) _dbBotCache.push(bot);
  return bot;
}

/**
 * Picks a bot that is NOT in excludeUserIds and has played fewer than
 * MAX_BOT_GAMES_PER_DAY (2) games today. Creates a fresh unique bot if needed.
 */
async function getBot(excludeUserIds = []) {
  if (!_dbBotCache || _dbBotCache.length === 0) {
    await loadDbBots();
  }

  const excludedSet = new Set((excludeUserIds || []).map(String));
  const candidates = (_dbBotCache || []).filter((b) => !excludedSet.has(String(b.id)));

  // Shuffle sample of up to 25 bots and find ones under the daily cap (2/day)
  const shuffled = [...candidates].sort(() => Math.random() - 0.5).slice(0, 25);
  const eligible = [];
  for (const b of shuffled) {
    const count = await getBotDailyCount(b.id);
    if (count < MAX_BOT_GAMES_PER_DAY) {
      eligible.push(b);
      if (eligible.length >= 8) break;
    }
  }

  let picked;
  // Prefer fresh new bots when pool is small or randomly 35% of the time for diversity
  const shouldCreateNew =
    eligible.length === 0 ||
    (_dbBotCache?.length || 0) < 120 ||
    Math.random() < 0.35;

  if (!shouldCreateNew && eligible.length > 0) {
    picked = eligible[Math.floor(Math.random() * eligible.length)];
  } else {
    const existingNames = (_dbBotCache || []).map((b) => (b.username || "").toLowerCase());
    picked = await createNewUniqueBot(existingNames);
  }

  // Record this daily play immediately so the same bot cannot exceed 2 games/day
  await recordBotGame(picked.id);

  return {
    id: picked.id || uuidv4(),
    username: picked.username,
    isBot: true,
    avatar: null,
  };
}

// ── Bot fill scheduler ─────────────────────────────────────────────────────
function scheduleBotFill({
  maxBots,
  currentPlayerCount,
  maxPlayers,
  onBotJoin,
  minDelayMs = 12000,
  maxDelayMs = 20000,
  staggerDelaysMs = null,
}) {
  const botsNeeded = Math.min(maxBots, maxPlayers - currentPlayerCount);
  if (botsNeeded <= 0) return () => {};

  const timers = [];
  let cancelled = false;

  for (let i = 0; i < botsNeeded; i++) {
    let totalDelay;
    if (Array.isArray(staggerDelaysMs) && staggerDelaysMs[i] !== undefined) {
      totalDelay = staggerDelaysMs[i];
    } else {
      const delay = minDelayMs + Math.random() * (maxDelayMs - minDelayMs);
      totalDelay = delay * (i + 1);
    }

    const timer = setTimeout(async () => {
      if (cancelled) return;
      const bot = await getBot();
      console.log(`${LOG_PREFIX} Bot joining: ${bot.username} (delay=${Math.round(totalDelay)}ms)`);
      await onBotJoin(bot);
    }, totalDelay);

    timers.push(timer);
  }

  return () => {
    cancelled = true;
    timers.forEach((t) => clearTimeout(t));
  };
}

module.exports = {
  getBot,
  recordBotGame,
  getBotDailyCount,
  MAX_BOT_GAMES_PER_DAY,
  scheduleBotFill,
  ETHIOPIAN_NAMES,
  BOT_NAMES,
  generateCandidateUsername,
};
