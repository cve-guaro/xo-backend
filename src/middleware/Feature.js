const { pool, redis, getGlobalSetting, invalidateGlobalSettingCache } = require('../db/index');
const { invalidateLockdownCache } = require('./Security');
const { SETTING_KEYS } = require('../../../shared/settingKeys');

let _featuresMemCache = { data: null, expiresAt: 0 };
const FEATURES_MEM_TTL_MS = 15_000;
const FEATURES_REDIS_KEY = 'cache:api_features';

function invalidateFeaturesCache() {
  _featuresMemCache = { data: null, expiresAt: 0 };
}

async function clearAllMaintenanceCaches(settingKey = null) {
  invalidateFeaturesCache();
  invalidateLockdownCache();
  if (settingKey) invalidateGlobalSettingCache(settingKey);

  const dels = [
    redis.del(FEATURES_REDIS_KEY),
    redis.del('system_lockdown_status'),
    redis.del(`feature_status_${SETTING_KEYS.SYSTEM_EMERGENCY_LOCKOUT}`),
    redis.del(`feature_status_${SETTING_KEYS.MOBILE_APP_LOCKOUT}`),
    redis.del(`feature_status_${SETTING_KEYS.ROOMS_LOCKED}`),
    redis.del(`feature_status_${SETTING_KEYS.MAINTENANCE_MODE}`),
    redis.del(`feature_status_${SETTING_KEYS.FEATURE_DEPOSITS}`),
    redis.del(`feature_status_${SETTING_KEYS.FEATURE_WITHDRAWALS}`),
    redis.del(`feature_status_${SETTING_KEYS.FEATURE_MATCHMAKING}`),
    redis.del(`feature_status_${SETTING_KEYS.FEATURE_FRIEND_MATCH}`),
    redis.del(`feature_status_${SETTING_KEYS.FEATURE_LEADERBOARD}`),
    redis.del(`feature_status_${SETTING_KEYS.LEADERBOARD_ENABLED}`),
  ];
  if (settingKey) {
    dels.push(redis.del(`global_setting:${settingKey}`));
    dels.push(redis.del(`feature_status_${settingKey}`));
  }
  await Promise.all(dels).catch(() => {});
}

async function getPublicFeatureFlags() {
  const now = Date.now();
  if (_featuresMemCache.data && now < _featuresMemCache.expiresAt) {
    return _featuresMemCache.data;
  }

  try {
    const cached = await redis.get(FEATURES_REDIS_KEY);
    if (cached) {
      const parsed = JSON.parse(cached);
      _featuresMemCache = { data: parsed, expiresAt: now + FEATURES_MEM_TTL_MS };
      return parsed;
    }
  } catch (cacheErr) {
    console.warn('[FEATURES] Redis cache read failed (falling through to DB):', cacheErr.message);
  }

  const { rows } = await pool.query(
    `SELECT key, value FROM global_settings
     WHERE key LIKE 'feature_%' OR key = ANY($1::text[])`,
    [[
      SETTING_KEYS.SYSTEM_EMERGENCY_LOCKOUT,
      SETTING_KEYS.MAINTENANCE_MODE,
      SETTING_KEYS.LEADERBOARD_ENABLED,
      SETTING_KEYS.LOCKDOWN_WHITELIST,
    ]]
  );
  const features = {};
  rows.forEach((r) => { features[r.key] = r.value; });
  _featuresMemCache = { data: features, expiresAt: Date.now() + FEATURES_MEM_TTL_MS };

  try {
    await redis.setex(FEATURES_REDIS_KEY, 30, JSON.stringify(features));
  } catch (cacheErr) {
    console.warn('[FEATURES] Redis cache write failed (non-fatal):', cacheErr.message);
  }
  return features;
}

async function isFeatureEnabled(featureKey, defaultValue = true) {
  try {
    const cacheKey = `feature_status_${featureKey}`;
    const cached = await redis.get(cacheKey).catch(() => null);
    if (cached === '1') return true;
    if (cached === '0') return false;

    const { rows } = await pool.query('SELECT value FROM global_settings WHERE key = $1', [featureKey]);
    const isEnabled = rows.length ? (rows[0].value === true || rows[0].value === 'true') : defaultValue;
    await redis.setex(cacheKey, 60, isEnabled ? '1' : '0').catch(() => {});
    return isEnabled;
  } catch (_) {
    return defaultValue;
  }
}

async function isMaintenanceModeActive() {
  try {
    const val = await getGlobalSetting(SETTING_KEYS.MAINTENANCE_MODE, false);
    return val === true || val === 'true';
  } catch (_) {
    return false;
  }
}

async function isBypassMaintenanceUser(userId, fallbackRole = null) {
  const bypassRoles = ['superadmin', 'maintenance_admin', 'maintenance', 'admin'];
  if (fallbackRole && bypassRoles.includes(String(fallbackRole).toLowerCase())) return true;
  if (!userId) return false;
  try {
    const { rows } = await pool.query('SELECT role FROM users WHERE id = $1::uuid LIMIT 1', [String(userId)]);
    const role = rows[0]?.role ? String(rows[0].role).toLowerCase() : '';
    return bypassRoles.includes(role);
  } catch (_) {
    return false;
  }
}

/**
 * Check if a non-admin user can start/join gameplay or friend invites under current maintenance/feature locks.
 * Returns { allowed: true } or { allowed: false, code, message }.
 */
async function checkGameplayFeatureAccess(userId, featureKey, fallbackRole = null) {
  const bypass = await isBypassMaintenanceUser(userId, fallbackRole);
  if (bypass) return { allowed: true };

  if (await isMaintenanceModeActive()) {
    return {
      allowed: false,
      code: 'MAINTENANCE_MODE',
      message: 'Platform is currently in maintenance mode. New matches are temporarily paused.',
    };
  }
  if (featureKey && !(await isFeatureEnabled(featureKey, true))) {
    return {
      allowed: false,
      code: 'FEATURE_DISABLED',
      message: 'This feature is currently disabled for maintenance. Please try again later.',
    };
  }
  return { allowed: true };
}

/**
 * Middleware factory to check if a specific feature is enabled.
 * If disabled, returns 503 Service Unavailable.
 */
function checkFeature(featureKey) {
  return async (req, res, next) => {
    try {
      if (req.user && ['superadmin', 'maintenance_admin', 'maintenance', 'admin'].includes(req.user.role)) {
        return next();
      }

      const isEnabled = await isFeatureEnabled(featureKey, true);
      if (!isEnabled) {
        return res.status(503).json({
          error: 'Feature Disabled',
          message: 'This feature is currently disabled for maintenance. Please try again later.'
        });
      }

      next();
    } catch (err) {
      console.error(`[FEATURE CHECK] Error checking ${featureKey}:`, err);
      next();
    }
  };
}

module.exports = {
  checkFeature,
  isFeatureEnabled,
  isMaintenanceModeActive,
  isBypassMaintenanceUser,
  checkGameplayFeatureAccess,
  getPublicFeatureFlags,
  invalidateFeaturesCache,
  clearAllMaintenanceCaches,
};
