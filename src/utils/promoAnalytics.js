// src/utils/promoAnalytics.js — Per-promotion popup reach & engagement tracking
// Writes to Postgres `promo_popup_events` when migrated, with safe in-memory fallback
// if migration 016 has not been applied yet (Postgres 42P01).

const { pool } = require('../db');

const _memStore = new Map();

function ensureBucket(popupId) {
  const key = String(popupId);
  let bucket = _memStore.get(key);
  if (!bucket) {
    bucket = {
      views: 0,
      uniqueViewers: new Set(),
      completed: 0,
      dismissedEarly: 0,
      totalWatchSec: 0,
      watchCount: 0,
      lastViewedAt: null,
    };
    _memStore.set(key, bucket);
  }
  return bucket;
}

function emptyMetrics(totalAudience = 0) {
  return {
    views: 0,
    uniqueUsers: 0,
    totalAudience,
    reachPct: 0,
    completed: 0,
    dismissedEarly: 0,
    completionRate: 0,
    avgWatchSec: 0,
    lastViewedAt: null,
  };
}

/**
 * Record a single popup view, timer completion, or early dismissal for a specific promo popup.
 */
async function recordPromoPopupEvent({ popupId, userId = null, viewerKey, eventType, watchSeconds = 0 }) {
  if (!popupId || !viewerKey) return;
  const cleanType = eventType === 'complete' || eventType === 'dismiss' ? eventType : 'view';
  const cleanWatch = Math.max(0, Math.min(300, Math.round(Number(watchSeconds) || 0)));
  const idStr = String(popupId);
  const viewerStr = String(viewerKey).slice(0, 128);
  const nowIso = new Date().toISOString();

  const bucket = ensureBucket(idStr);
  if (cleanType === 'view') {
    bucket.views += 1;
    bucket.uniqueViewers.add(viewerStr);
    bucket.lastViewedAt = nowIso;
  } else if (cleanType === 'complete') {
    bucket.completed += 1;
    bucket.totalWatchSec += cleanWatch;
    bucket.watchCount += 1;
  } else if (cleanType === 'dismiss') {
    bucket.dismissedEarly += 1;
    bucket.totalWatchSec += cleanWatch;
    bucket.watchCount += 1;
  }

  try {
    await pool.query(
      `INSERT INTO promo_popup_events (popup_id, user_id, viewer_key, event_type, watch_seconds)
       VALUES ($1, $2, $3, $4, $5)`,
      [idStr, userId || null, viewerStr, cleanType, cleanWatch],
    );
  } catch (err) {
    if (err && err.code !== '42P01') {
      console.warn('[PROMO_ANALYTICS] insert failed (non-fatal):', err.message);
    }
  }
}

/**
 * Fetch per-promotion reach analytics keyed by popup ID.
 */
async function getPromoPopupAnalyticsMap(popupIds = []) {
  const cleanIds = Array.from(new Set(popupIds.filter(Boolean).map((id) => String(id))));
  let totalAudience = 0;
  try {
    const audienceRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM users WHERE COALESCE(banned, false) = false`);
    totalAudience = Number(audienceRes.rows[0]?.cnt || 0);
  } catch {}

  const result = {};
  for (const id of cleanIds) {
    result[id] = emptyMetrics(totalAudience);
  }
  if (cleanIds.length === 0) return result;

  try {
    const { rows } = await pool.query(
      `SELECT
         popup_id::text AS popup_id,
         COUNT(*) FILTER (WHERE event_type = 'view')::int AS views,
         COUNT(DISTINCT viewer_key) FILTER (WHERE event_type = 'view')::int AS unique_users,
         COUNT(*) FILTER (WHERE event_type = 'complete')::int AS completed,
         COUNT(*) FILTER (WHERE event_type = 'dismiss')::int AS dismissed_early,
         COALESCE(AVG(watch_seconds) FILTER (WHERE event_type IN ('complete', 'dismiss')), 0)::numeric AS avg_watch,
         MAX(created_at) FILTER (WHERE event_type = 'view') AS last_viewed_at
       FROM promo_popup_events
       WHERE popup_id = ANY($1::uuid[])
       GROUP BY popup_id`,
      [cleanIds],
    );

    for (const r of rows) {
      const views = Number(r.views || 0);
      const uniqueUsers = Number(r.unique_users || 0);
      const completed = Number(r.completed || 0);
      const dismissedEarly = Number(r.dismissed_early || 0);
      const reachPct = totalAudience > 0 ? Math.min(100, Math.round((uniqueUsers / totalAudience) * 1000) / 10) : 0;
      const denom = completed + dismissedEarly;
      const completionRate = denom > 0 ? Math.round((completed / denom) * 1000) / 10 : views > 0 ? 100 : 0;
      result[r.popup_id] = {
        views,
        uniqueUsers,
        totalAudience,
        reachPct,
        completed,
        dismissedEarly,
        completionRate,
        avgWatchSec: Math.round(Number(r.avg_watch || 0) * 10) / 10,
        lastViewedAt: r.last_viewed_at || null,
      };
    }
    return result;
  } catch (err) {
    if (err && err.code !== '42P01') {
      console.warn('[PROMO_ANALYTICS] query failed (falling back to memory):', err.message);
    }
  }

  for (const id of cleanIds) {
    const b = _memStore.get(id);
    if (!b) continue;
    const uniqueUsers = b.uniqueViewers.size;
    const denom = b.completed + b.dismissedEarly;
    result[id] = {
      views: b.views,
      uniqueUsers,
      totalAudience,
      reachPct: totalAudience > 0 ? Math.min(100, Math.round((uniqueUsers / totalAudience) * 1000) / 10) : 0,
      completed: b.completed,
      dismissedEarly: b.dismissedEarly,
      completionRate: denom > 0 ? Math.round((b.completed / denom) * 1000) / 10 : b.views > 0 ? 100 : 0,
      avgWatchSec: b.watchCount > 0 ? Math.round((b.totalWatchSec / b.watchCount) * 10) / 10 : 0,
      lastViewedAt: b.lastViewedAt,
    };
  }
  return result;
}

module.exports = {
  recordPromoPopupEvent,
  getPromoPopupAnalyticsMap,
};
