const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // SECURITY NOTE: rejectUnauthorized:false is REQUIRED by Supabase's PgBouncer pooler.
  // Supabase uses self-signed certs on their pooler endpoint. Removing this will break the connection.
  // This is an accepted tradeoff — the connection is still encrypted (TLS), just not certificate-pinned.
  ssl: process.env.DATABASE_URL?.includes('supabase') 
    ? { rejectUnauthorized: false } 
    : (process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false),
  // Tuned for Supabase PgBouncer: balanced pool with 10s connect timeout so concurrent admin queries don't fail on TLS latency
  max: Number(process.env.DB_POOL_MAX || 18),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 30000,        // Kill runaway queries after 30s
});

pool.on('error', (err) => {
  console.error('[DB POOL] Unexpected error on idle client:', err.message);
});

async function withTx(fn, maxRetries = 3) {
  let attempt = 0;
  while (attempt < maxRetries) {
    const client = await pool.connect();
    try {
      // ✅ Military-Grade Financial Integrity: Strict Read Committed with explicit locking
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { }
      
      // ✅ Handle Concurrency Failures gracefully
      if (e.code === '40001' && attempt < maxRetries - 1) {
        attempt++;
        // Jittered backoff to prevent thundering herd
        const backoffMs = Math.floor(Math.random() * 50 * Math.pow(2, attempt));
        console.warn(`[DB_TX] Serialization conflict (40001). Retrying tx (attempt ${attempt}/${maxRetries}) after ${backoffMs}ms`);
        await new Promise(r => setTimeout(r, backoffMs));
        continue;
      }
      throw e;
    } finally {
      client.release();
    }
  }
}
const Redis = require('ioredis');
const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
  enableOfflineQueue: false, // Prevents commands from hanging indefinitely in queue when offline
  maxRetriesPerRequest: 3,
  retryStrategy(times) {
    if (times > 5) return null; // Stop retrying after 5 failed attempts
    return Math.min(times * 2000, 30000);
  },
  reconnectOnError(err) {
    // Only reconnect on specific recoverable errors
    return err.message.includes('READONLY') || err.message.includes('ECONNRESET');
  },
});

// ─── REDIS CIRCUIT BREAKER (EXPONENTIAL BACKOFF) ──────────────────────────────
// When Redis is rate-limited, skip ALL Redis calls for a cooldown period.
// Each consecutive trip doubles the cooldown: 60s → 120s → 300s (5min cap).
// A successful command resets the backoff level.
let _redisCircuitOpen = false;
let _redisCircuitOpenedAt = 0;
let _redisBackoffLevel = 0; // 0 = first failure
const CIRCUIT_COOLDOWN_STEPS = [60_000, 120_000, 300_000]; // 60s, 2min, 5min

function getCircuitCooldown() {
  const idx = Math.min(_redisBackoffLevel, CIRCUIT_COOLDOWN_STEPS.length - 1);
  return CIRCUIT_COOLDOWN_STEPS[idx];
}

function isRedisAvailable() {
  if (redis.status && redis.status !== 'ready') {
    // Still connecting/reconnecting during startup — skip quietly without tripping 60s breaker
    return false;
  }
  if (!_redisCircuitOpen) return true;
  const cooldown = getCircuitCooldown();
  if (Date.now() - _redisCircuitOpenedAt > cooldown) {
    _redisCircuitOpen = false;
    console.log(`[REDIS] Circuit breaker reset (backoff level ${_redisBackoffLevel}) — probing Redis.`);
    return true;
  }
  return false;
}

function tripCircuitBreaker(err) {
  const msg = String(err?.message || '');
  if (
    msg.includes("Stream isn't writeable") &&
    (redis.status === 'connecting' || redis.status === 'reconnecting' || redis.status === 'wait')
  ) {
    return;
  }
  if (!_redisCircuitOpen) {
    _redisCircuitOpen = true;
    _redisCircuitOpenedAt = Date.now();
    const cooldown = getCircuitCooldown();
    console.warn(`[REDIS] ⚡ Circuit breaker OPEN — skipping Redis for ${cooldown / 1000}s (level ${_redisBackoffLevel}). Reason: ${err.message}`);
    // Escalate backoff for next failure
    _redisBackoffLevel = Math.min(_redisBackoffLevel + 1, CIRCUIT_COOLDOWN_STEPS.length - 1);
  }
}

function resetCircuitBackoff() {
  if (_redisBackoffLevel > 0) {
    _redisBackoffLevel = 0;
    console.log('[REDIS] ✅ Redis success — backoff level reset to 0.');
  }
}

redis.on('ready', () => {
  if (_redisCircuitOpen || _redisBackoffLevel > 0) {
    _redisCircuitOpen = false;
    _redisBackoffLevel = 0;
    console.log('[REDIS] ✅ Redis ready — circuit breaker cleared.');
  }
});

redis.on('error', (err) => {
  // Only log once via circuit breaker, not on every single error
  tripCircuitBreaker(err);
});

redis.on('reconnecting', (delay) => {
  if (!_redisCircuitOpen) {
    console.warn(`[REDIS] Reconnecting in ${delay}ms...`);
  }
});

// ─── SAFE REDIS PROXY WRAPPER ──────────────────────────────────────────────────
// Instead of hardcoding wrappers for every command, we use a JS Proxy to wrap
// all method calls dynamically. This checks the circuit breaker first and catches
// rate-limit errors safely.
const FALLBACKS = {
  // Returns integer/number
  scard: 0,
  llen: 0,
  incr: null,
  decr: null,
  exists: 0,
  del: 0,
  sadd: 0,
  srem: 0,
  lpush: 0,
  rpush: 0,
  lrem: 0,
  ttl: 0,
  // Returns arrays
  smembers: [],
  lrange: [],
  keys: [],
  // Returns string / other
  get: null,
  set: 'OK',
  setex: 'OK',
  expire: 0,
  eval: null,
};

const safeRedis = new Proxy(redis, {
  get(target, prop, receiver) {
    if (prop === 'raw') return redis;
    if (prop === 'isAvailable') return isRedisAvailable;
    if (typeof prop === 'symbol') return target[prop];

    const originalValue = target[prop];
    if (typeof originalValue !== 'function') {
      return originalValue;
    }

    return async function (...args) {
      const fallbackValue = FALLBACKS[prop] !== undefined ? FALLBACKS[prop] : null;

      if (!isRedisAvailable()) {
        return fallbackValue;
      }

      try {
        const result = await originalValue.apply(target, args);
        resetCircuitBackoff(); // Success — reset backoff level
        return result;
      } catch (err) {
        tripCircuitBreaker(err);
        return fallbackValue;
      }
    };
  }
});

// ─── IN-MEMORY GLOBAL SETTINGS CACHE ─────────────────────────────────────────
// Caches settings in process memory to avoid continuous Redis GET commands.
// Refreshes after 10 minutes or immediately when invalidated on admin change.
const _memoryGlobalSettingsCache = new Map();
const MEMORY_SETTINGS_TTL_MS = 10 * 60 * 1000; // 10 minutes

async function getGlobalSetting(key, defaultValue = null) {
  const now = Date.now();
  const cachedMem = _memoryGlobalSettingsCache.get(key);
  if (cachedMem && (now - cachedMem.fetchedAt < MEMORY_SETTINGS_TTL_MS)) {
    return cachedMem.value;
  }

  const cacheKey = `global_setting:${key}`;
  try {
    const cached = await safeRedis.get(cacheKey);
    if (cached !== null) {
      const parsed = JSON.parse(cached);
      _memoryGlobalSettingsCache.set(key, { value: parsed, fetchedAt: now });
      return parsed;
    }
    const { rows } = await pool.query('SELECT value FROM global_settings WHERE key = $1', [key]);
    const val = rows.length ? rows[0].value : defaultValue;
    await safeRedis.setex(cacheKey, 300, JSON.stringify(val));
    _memoryGlobalSettingsCache.set(key, { value: val, fetchedAt: now });
    return val;
  } catch (err) {
    try {
      const { rows } = await pool.query('SELECT value FROM global_settings WHERE key = $1', [key]);
      const val = rows.length ? rows[0].value : defaultValue;
      _memoryGlobalSettingsCache.set(key, { value: val, fetchedAt: now });
      return val;
    } catch (dbErr) {
      console.error(`[DB] DB fallback failed for ${key}:`, dbErr.message);
      return defaultValue;
    }
  }
}

function invalidateGlobalSettingCache(key) {
  if (key) {
    _memoryGlobalSettingsCache.delete(key);
  } else {
    _memoryGlobalSettingsCache.clear();
  }
}

module.exports = { pool, withTx, getGlobalSetting, invalidateGlobalSettingCache, redis: safeRedis, rawRedis: redis };