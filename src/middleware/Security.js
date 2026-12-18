const { pool, redis } = require('../db/index');
const { getLiveUserRole } = require('./Auth');
const { SETTING_KEYS } = require('../../../shared/settingKeys');

// Short-TTL in-memory cache for lockdown status (5s, matching Redis TTL)
let _lockdownMemCache = { data: null, expiresAt: 0 };
const LOCKDOWN_MEM_TTL_MS = 5_000;

function invalidateLockdownCache() {
  _lockdownMemCache = { data: null, expiresAt: 0 };
}

// Admin phone numbers (both local and 251-prefixed formats)
const ADMIN_PHONES = [
  '0961111106', '251961111106', '+251961111106',
  '0939484533', '251939484533', '+251939484533',
  '0995270894', '251995270894', '+251995270894'
];

function normalizePhoneVariants(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return [];
  const variants = new Set([String(raw || '').trim(), digits]);
  if (/^251\d{9}$/.test(digits)) {
    variants.add(`0${digits.slice(3)}`);
    variants.add(`+${digits}`);
  } else if (/^0\d{9}$/.test(digits)) {
    variants.add(`251${digits.slice(1)}`);
    variants.add(`+251${digits.slice(1)}`);
  }
  return Array.from(variants);
}

// Roles that can bypass the lockdown
const BYPASS_ROLES = ['superadmin', 'maintenance', 'maintenance_admin', 'admin'];

// Routes that should NEVER be blocked (webhooks, callbacks, health, etc.)
const ALWAYS_ALLOW_PATHS = [
  '/health',
  '/payments/webhook',        // Chapa webhook callback
  '/payments/chapa-bounce',   // Chapa redirect bounce page
  '/payments/chapa-banks',    // Bank list (public info)
  '/api/features',            // Needed to detect lockdown status
];

/**
 * Security middleware to check for global system locks.
 * If 'system_emergency_lockout' is true in global_settings,
 * all non-admin routes will return 503 Service Unavailable.
 * 
 * Bypass rules (in order):
 * 1. Always-allow paths (webhooks, health, callbacks)
 * 2. Admin panel routes (/admin/*)
 * 3. Admin phone numbers in request body (for OTP login)
 * 4. Valid JWT with admin role or admin phone number
 * 5. If none match → check lockdown flag → block if locked
 */
async function systemLockdownCheck(req, res, next) {
  try {
    const url = req.originalUrl.split('?')[0]; // Strip query params for matching

    // ─── BYPASS 0: Local development only ───
    // SECURITY: Only bypass via explicit NODE_ENV check.
    // IP-based checks (127.0.0.1, ::1) were removed because X-Forwarded-For
    // can be spoofed by attackers to bypass the lockdown.
    if (process.env.NODE_ENV === 'development') {
      return next();
    }

    // ─── BYPASS 1: Always-allow paths (webhooks, callbacks, health) ───
    if (ALWAYS_ALLOW_PATHS.some(p => url.startsWith(p))) {
      return next();
    }

    // ─── BYPASS 2: Admin panel routes ───
    if (url.startsWith('/admin')) {
      return next();
    }

    // ─── BYPASS 3: Admin phone numbers or Admin/Maintenance/Super Admin guest test login during lockdown ───
    if (req.body && req.body.number) {
      const num = String(req.body.number).replace(/\+/g, '');
      const isTestPrivilegedNum = process.env.ENABLE_TEST_LOGIN !== 'false' && (
        num === '251900000007' || num === '0900000007' ||
        num === '251900000006' || num === '0900000006' ||
        num === '251900000005' || num === '0900000005'
      );
      if (isTestPrivilegedNum || ADMIN_PHONES.includes(num) || ADMIN_PHONES.includes(req.body.number)) {
        return next();
      }
    }
    if (process.env.ENABLE_TEST_LOGIN !== 'false' && (url.endsWith('/guest-login') || url.endsWith('/guest-accounts'))) {
      const gi = Number(req.body?.guestIndex);
      if (url.endsWith('/guest-accounts') || gi === 5 || gi === 6 || gi === 7) {
        return next();
      }
    }

    // ─── BYPASS 4: Valid JWT with admin role or admin phone ───
    let verifiedPayload = null;
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      try {
        const token = authHeader.slice(7);
        const jwt = require('jsonwebtoken');
        const pubKey = process.env.JWT_PUBLIC_KEY || process.env.JWT_SECRET;
        const payload = (req._verifiedJwt && req._verifiedJwtToken === token)
          ? req._verifiedJwt
          : jwt.verify(token, pubKey, { algorithms: ["HS256"] });

        if (payload) {
          req._verifiedJwt = payload;
          req._verifiedJwtToken = token;
          verifiedPayload = payload;

          // Check role from JWT
          if (BYPASS_ROLES.includes(payload.role)) {
            return next();
          }

          // Check phone number from JWT
          const jwtNumber = payload.number ? String(payload.number).replace(/\+/g, '') : null;
          if (jwtNumber && ADMIN_PHONES.includes(jwtNumber)) {
            return next();
          }

          // Check live role via shared cache/dedup (JWT role may be stale)
          const userId = payload.sub || payload.userId || payload.id;
          if (userId) {
            try {
              const liveRole = await getLiveUserRole(req, userId, null);
              if (liveRole && BYPASS_ROLES.includes(liveRole)) {
                return next();
              }
            } catch (_) { /* DB error — fall through to lockdown check */ }
          }
        }
      } catch (e) {
        // JWT verification failed — not an admin, fall through
      }
    }

    // Exempt external webhooks and return URLs from lockdown
    if (req.path.startsWith('/payments/chapa-return') || req.path.startsWith('/payments/chapa-webhook')) {
      return next();
    }

    // ─── CHECK LOCKDOWN STATUS ───
    let isEmergencyLocked = false;
    let isMobileLocked = false;
    let whitelist = [];

    const now = Date.now();
    if (_lockdownMemCache.data && now < _lockdownMemCache.expiresAt) {
      isEmergencyLocked = _lockdownMemCache.data.isEmergencyLocked;
      isMobileLocked = _lockdownMemCache.data.isMobileLocked;
      whitelist = _lockdownMemCache.data.whitelist || [];
    } else {
      const cacheKey = 'system_lockdown_status';
      const cachedStatus = await redis.get(cacheKey);

      if (cachedStatus) {
        const status = JSON.parse(cachedStatus);
        isEmergencyLocked = status.isEmergencyLocked;
        isMobileLocked = status.isMobileLocked;
        whitelist = status.whitelist || [];
        _lockdownMemCache = {
          data: { isEmergencyLocked, isMobileLocked, whitelist },
          expiresAt: now + LOCKDOWN_MEM_TTL_MS,
        };
      } else {
        const { rows } = await pool.query(
          `SELECT key, value FROM global_settings WHERE key = ANY($1::text[])`,
          [[SETTING_KEYS.SYSTEM_EMERGENCY_LOCKOUT, SETTING_KEYS.MOBILE_APP_LOCKOUT, SETTING_KEYS.LOCKDOWN_WHITELIST]]
        );
        for (const r of rows) {
          if (r.key === SETTING_KEYS.SYSTEM_EMERGENCY_LOCKOUT) isEmergencyLocked = (r.value === true || r.value === 'true');
          if (r.key === SETTING_KEYS.MOBILE_APP_LOCKOUT) isMobileLocked = (r.value === true || r.value === 'true');
          if (r.key === SETTING_KEYS.LOCKDOWN_WHITELIST) whitelist = Array.isArray(r.value) ? r.value : [];
        }
        const statusObj = { isEmergencyLocked, isMobileLocked, whitelist };
        _lockdownMemCache = { data: statusObj, expiresAt: now + LOCKDOWN_MEM_TTL_MS };
        await redis.setex(cacheKey, 5, JSON.stringify(statusObj));
      }
    }

    if (isEmergencyLocked) {
      // Check if user is in whitelist (normalized phone formats + case-insensitive username)
      let isWhitelisted = false;
      if (verifiedPayload) {
        const normalizedWhitelist = new Set();
        whitelist.forEach((entry) => {
          normalizePhoneVariants(entry).forEach((v) => normalizedWhitelist.add(v.toLowerCase()));
          normalizedWhitelist.add(String(entry || '').trim().toLowerCase());
        });
        const phoneVars = normalizePhoneVariants(verifiedPayload.number);
        if (phoneVars.some((v) => normalizedWhitelist.has(v.toLowerCase()))) {
          isWhitelisted = true;
        }
        if (verifiedPayload.username && normalizedWhitelist.has(String(verifiedPayload.username).trim().toLowerCase())) {
          isWhitelisted = true;
        }
      }

      if (!isWhitelisted) {
        return res.status(503).json({
          error: 'System Maintenance',
          message: 'The platform is temporarily locked for security maintenance. Please try again later.'
        });
      }
    }

    if (isMobileLocked && req.isWeb === false) {
      return res.status(403).json({
        error: 'App Deprecated',
        message: 'The mobile app is no longer supported. Please use the website to access your account.'
      });
    }

    next();
  } catch (err) {
    console.error('[SECURITY] Lockdown check error:', err);
    next(); // Continue on error to prevent total blackout if settings table fails
  }
}

module.exports = { systemLockdownCheck, invalidateLockdownCache };
