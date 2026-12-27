const jwt = require('jsonwebtoken');
const { pool, redis } = require('../db/index');
const { logAnomaly } = require('./AnomalyMonitor');



const JWT_SECRET = process.env.JWT_PUBLIC_KEY || process.env.JWT_SECRET;

if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set. Server cannot start securely.');
  process.exit(1);
}
const pubKey = JWT_SECRET;

// Bounded short-TTL in-memory role cache to prevent DB stampedes on Redis circuit-break
const _roleMemCache = new Map();
const ROLE_MEM_TTL_MS = 15_000;
const ROLE_MEM_MAX = 5000;

function invalidateUserRoleCache(userId) {
  if (userId) {
    _roleMemCache.delete(String(userId));
  } else {
    _roleMemCache.clear();
  }
}

function setRoleMemCache(uid, role) {
  if (_roleMemCache.size >= ROLE_MEM_MAX) {
    const oldestKey = _roleMemCache.keys().next().value;
    _roleMemCache.delete(oldestKey);
  }
  _roleMemCache.set(uid, { role, expiresAt: Date.now() + ROLE_MEM_TTL_MS });
}

async function getLiveUserRole(req, userId, fallbackRole = 'user') {
  if (!userId) return fallbackRole;
  const uid = String(userId);

  // 1. Request-level deduplication (shared between Security.js & Auth.js)
  if (req && req._resolvedRoleUserId === uid && req._resolvedUserRole !== undefined) {
    return req._resolvedUserRole;
  }

  // 2. Short-TTL in-memory cache
  const mem = _roleMemCache.get(uid);
  if (mem && Date.now() < mem.expiresAt) {
    if (req) {
      req._resolvedRoleUserId = uid;
      req._resolvedUserRole = mem.role;
    }
    return mem.role;
  }

  // 3. Redis + DB fallback
  try {
    const cacheKey = `user_role:${uid}`;
    const cachedRole = await redis.get(cacheKey);
    if (cachedRole) {
      setRoleMemCache(uid, cachedRole);
      if (req) {
        req._resolvedRoleUserId = uid;
        req._resolvedUserRole = cachedRole;
      }
      return cachedRole;
    }

    const { rows } = await pool.query('SELECT role FROM users WHERE id = $1', [uid]);
    if (rows.length) {
      const liveRole = rows[0].role || 'user';
      setRoleMemCache(uid, liveRole);
      if (req) {
        req._resolvedRoleUserId = uid;
        req._resolvedUserRole = liveRole;
      }
      await redis.setex(cacheKey, 300, liveRole);
      return liveRole;
    }
  } catch (_) {
    /* keep fallbackRole on transient DB error without caching fallback */
  }

  return fallbackRole;
}

async function auth(req, res, next) {
  try {
    // Prefer JWT in Authorization: Bearer
    const hdr = req.headers.authorization || '';
    const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : hdr;
    if (token && pubKey) {
      // ✅ Military-Grade: Check if token was explicitly revoked
      let isBlacklisted = null;
      try {
        isBlacklisted = await redis.get(`jwt_bl:${token}`);
      } catch (redisErr) {
        console.warn('[AUTH] Redis blacklist check failed (non-fatal):', redisErr.message);
      }
      if (isBlacklisted) {
        return res.status(401).json({ error: 'Token revoked' });
      }

      const payload = (req._verifiedJwt && req._verifiedJwtToken === token)
        ? req._verifiedJwt
        : jwt.verify(token, pubKey, { algorithms: ['HS256'] });
      req._verifiedJwt = payload;
      req._verifiedJwtToken = token;
      const userId = payload.sub || payload.userId || payload.id;

      // ✅ Always fetch the LIVE role (request dedup -> 15s mem -> Redis -> DB)
      const liveRole = await getLiveUserRole(req, userId, payload.role || 'user');

      req.user = {
        id: userId,
        phone_number: payload.number,
        role: liveRole,
      };
      return next();
    }

    return res.status(401).json({ error: 'Unauthorized' });
  } catch (err) {
    // TokenExpiredError or stale signature from client local storage is NORMAL — user just needs to re-auth. Never flag as anomaly.
    const msg = String(err.message || '').toLowerCase();
    if (err.name === 'TokenExpiredError' || msg.includes('invalid signature') || msg.includes('jwt malformed') || msg.includes('jwt expired')) {
      return res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
    }
    // All other suspicious JWT crashes (e.g. injection attempts) ARE logged
    await logAnomaly(req, `JWT validation crash: ${err.message}`);
    return res.status(401).json({ error: 'Unauthorized' });
  }
}

/**
 * Chains auth + admin role guard.
 * Returns 403 if user is authenticated but not an admin or superadmin.
 */
 function adminAuth(req, res, next) {
   auth(req, res, () => {
     // 1. Must be authenticated
     if (!req.user) {
       return res.status(401).json({ error: 'Unauthorized' });
     }
     
     // 2. Must be an admin
     const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin' || req.user.role === 'maintenance' || req.user.role === 'maintenance_admin';
     if (!isAdmin) {
       return res.status(403).json({ error: 'Forbidden: Admin access required' });
     }

     // 3. PLATFORM CHECK: Admin access ONLY allowed via Web
     if (!req.isWeb) {
       console.warn(`[ADMIN_BLOCK] Admin attempt from non-web platform for user ${req.user.id}`);
       return res.status(403).json({ error: 'Forbidden: Admin dashboard only available on Web' });
     }

     next();
   });
 }

/**
 * Restricts to ONLY Super Admins (role-based, no hardcoded phones)
 */
 function superAdminAuth(req, res, next) {
   adminAuth(req, res, () => {
     if (req.user.role !== 'superadmin' && req.user.role !== 'maintenance' && req.user.role !== 'maintenance_admin') {
       return res.status(403).json({ error: 'Critical access denied: Only Super Admin can perform this action.' });
     }
     next();
   });
 }

/**
 * Extract structured temporary/permanent ban state from a users row (reads raw_user_meta_data.ban safely even without extra columns).
 */
function extractBanState(row) {
  if (!row || row.banned !== true) {
    return { banned: false, expired: false, ban_type: null, banned_until: null, ban_reason: null, banned_at: null };
  }
  let meta = row.raw_user_meta_data;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  const banMeta = (meta && typeof meta === 'object' && meta.ban && typeof meta.ban === 'object') ? meta.ban : null;
  const rawType = row.ban_type || banMeta?.type || 'permanent';
  const banType = rawType === 'temporary' ? 'temporary' : 'permanent';
  const bannedUntil = row.banned_until || banMeta?.until || null;
  const banReason = row.ban_reason || banMeta?.reason || null;
  const bannedAt = row.banned_at || banMeta?.bannedAt || null;

  if (banType === 'temporary' && bannedUntil) {
    const untilMs = new Date(bannedUntil).getTime();
    if (!Number.isNaN(untilMs) && Date.now() >= untilMs) {
      return { banned: false, expired: true, ban_type: null, banned_until: null, ban_reason: null, banned_at: null };
    }
  }

  return {
    banned: true,
    expired: false,
    ban_type: banType,
    banned_until: bannedUntil ? new Date(bannedUntil).toISOString() : null,
    ban_reason: banReason,
    banned_at: bannedAt || null,
  };
}

/**
 * Fetch live ban state for a user and automatically lift expired temporary bans.
 */
async function getUserBanState(userId) {
  if (!userId) return { banned: false, expired: false, ban_type: null, banned_until: null, ban_reason: null, banned_at: null };
  const { rows } = await pool.query(
    `SELECT banned, raw_user_meta_data FROM users WHERE id = $1::uuid LIMIT 1`,
    [String(userId)]
  );
  if (!rows.length) return { banned: false, expired: false, ban_type: null, banned_until: null, ban_reason: null, banned_at: null };
  const state = extractBanState(rows[0]);
  if (state.expired) {
    await pool.query(
      `UPDATE users SET banned = false, raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) - 'ban' WHERE id = $1::uuid`,
      [String(userId)]
    ).catch(() => {});
  }
  return state;
}

/**
 * Express middleware: rejects banned accounts (403 ACCOUNT_BANNED) from protected actions.
 */
async function requireNotBanned(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const banState = await getUserBanState(userId);
    req.banState = banState;
    if (banState.banned) {
      const isTemp = banState.ban_type === 'temporary';
      const msg = isTemp
        ? 'Your account is temporarily banned. You cannot deposit, withdraw, edit profile, or play any games.'
        : 'Your account is permanently banned. You cannot deposit, withdraw, edit profile, or play any games.';
      return res.status(403).json({
        error: 'ACCOUNT_BANNED',
        code: 'ACCOUNT_BANNED',
        message: msg,
        ban_type: banState.ban_type,
        banned_until: banState.banned_until,
        ban_reason: banState.ban_reason,
      });
    }
    return next();
  } catch (err) {
    console.error('[AUTH] requireNotBanned check error:', err.message);
    return res.status(500).json({ error: 'Failed to verify account status' });
  }
}

module.exports = {
  auth,
  adminAuth,
  superAdminAuth,
  getLiveUserRole,
  invalidateUserRoleCache,
  extractBanState,
  getUserBanState,
  requireNotBanned,
};
