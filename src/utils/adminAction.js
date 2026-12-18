const { withTx } = require('../db/index');
const { clearAllMaintenanceCaches } = require('../middleware/Feature');
const { emitToUserEvent } = require('../socket/game');

/**
 * Shared admin mutation helper:
 * 1) Persists the DB update inside one transaction (supports callback or global_settings map).
 * 2) Clears affected maintenance/feature caches when updating global_settings.
 * 3) Optionally writes an admin_audit_logs entry.
 * 4) Emits the socket event to the targeted users / room / broadcast after commit.
 *
 * @param {Function|Record<string, any>} update - async (client) => result OR { [settingKey]: value }
 * @param {string|null} eventName - Socket.IO event name to emit after DB commit
 * @param {any|Function} payload - Static payload or (dbResult) => payload
 * @param {object} [options]
 * @param {string|string[]|Function} [options.userId] - Target userId(s) or resolver (dbResult) => id | id[]
 * @param {string|string[]|Function} [options.userIds] - Alias for userId list
 * @param {string} [options.room] - Optional Socket.IO room name
 * @param {boolean} [options.broadcast] - Emit globally via io.emit when true
 * @param {object} [options.io] - Socket.IO server instance (defaults to global.io)
 * @param {{ adminId: string, action: string, targetId?: string|null, details?: any }} [options.audit]
 */
async function adminAction(update, eventName = null, payload = {}, options = {}) {
  let dbResult;
  const updatedKeys = [];

  if (typeof update === 'function') {
    dbResult = await withTx(async (client) => update(client));
  } else if (update && typeof update === 'object') {
    const entries = Object.entries(update);
    dbResult = await withTx(async (client) => {
      for (const [key, value] of entries) {
        updatedKeys.push(key);
        await client.query(
          `INSERT INTO global_settings (key, value) VALUES ($1, $2::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [key, JSON.stringify(value)]
        );
      }
      return { updated: update };
    });

    for (const key of updatedKeys) {
      await clearAllMaintenanceCaches(key);
    }
    if (updatedKeys.length === 0) {
      await clearAllMaintenanceCaches();
    }
  } else {
    throw new Error('adminAction requires an update function or settings object');
  }

  if (options.audit && options.audit.adminId && options.audit.action) {
    try {
      const { pool } = require('../db/index');
      await pool.query(
        `INSERT INTO admin_audit_logs (admin_id, action, target_id, details) VALUES ($1, $2, $3, $4::jsonb)`,
        [
          options.audit.adminId,
          options.audit.action,
          options.audit.targetId ?? null,
          JSON.stringify(options.audit.details ?? {}),
        ]
      );
    } catch (err) {
      console.error('[adminAction] audit log error:', err.message);
    }
  }

  if (eventName) {
    const resolvedPayload = typeof payload === 'function' ? payload(dbResult) : payload;
    const io = options.io || global.io;

    const rawTargets = options.userIds ?? options.userId;
    const resolvedTargets = typeof rawTargets === 'function' ? rawTargets(dbResult) : rawTargets;
    const targetList = Array.isArray(resolvedTargets)
      ? resolvedTargets.filter(Boolean)
      : resolvedTargets
      ? [resolvedTargets]
      : [];

    for (const uid of targetList) {
      try {
        emitToUserEvent(String(uid), eventName, resolvedPayload);
      } catch (err) {
        console.warn(`[adminAction] emitToUserEvent(${uid}, ${eventName}) error:`, err.message);
      }
    }

    if (options.room && io) {
      const rooms = Array.isArray(options.room) ? options.room : [options.room];
      for (const r of rooms) {
        if (r) io.to(String(r)).emit(eventName, resolvedPayload);
      }
    }

    if (options.broadcast && io) {
      io.emit(eventName, resolvedPayload);
    }
  }

  return dbResult;
}

module.exports = { adminAction };
