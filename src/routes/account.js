const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { pool, withTx } = require('../db/index'); // your Postgres client (pg.Pool)
const { ledgerFirstCredit } = require('../models/ledgerFirstCredit');
const { auth, requireNotBanned } = require('../middleware/Auth.js');
const { validate, schemas } = require('../middleware/Validation.js');
const { SETTING_KEYS } = require('../constants/settingKeys');
const { getSupabase, uploadFile, deleteFile } = require('../utils/supabaseStorage');

const router = express.Router();

// Avatar upload directory (fallback when Supabase Storage is not configured)
const uploadDir = path.join(__dirname, '../../public/uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const UPLOAD_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'uploads';

function safeImageExt(originalname, mimetype) {
  const rawExt = path.extname(originalname || '').toLowerCase();
  if (ALLOWED_IMAGE_EXTS.has(rawExt)) return rawExt;
  if (mimetype === 'image/png') return '.png';
  if (mimetype === 'image/webp') return '.webp';
  if (mimetype === 'image/gif') return '.gif';
  return '.jpg';
}

// Use memory storage so files can be uploaded directly to permanent Supabase Storage
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB limit (client-side compressed images are ~20KB)
  fileFilter: (req, file, cb) => {
    if (!file.mimetype || !file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image files are allowed'), false);
    }
    cb(null, true);
  }
});

async function removeOldAvatarFile(oldAvatar) {
  if (!oldAvatar) return;
  if (oldAvatar.startsWith('/uploads/')) {
    const filePath = path.join(uploadDir, path.basename(oldAvatar));
    if (fs.existsSync(filePath)) {
      fs.unlink(filePath, () => {});
    }
    return;
  }
  const marker = `/storage/v1/object/public/${UPLOAD_BUCKET}/`;
  const idx = oldAvatar.indexOf(marker);
  if (idx !== -1 && getSupabase()) {
    const objectPath = oldAvatar.slice(idx + marker.length).split('?')[0];
    if (objectPath) {
      await deleteFile(UPLOAD_BUCKET, objectPath).catch(() => {});
    }
  }
}

// POST /account/avatar — Upload compressed profile image
router.post('/avatar', auth, requireNotBanned, avatarUpload.single('avatar'), async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const cur = await pool.query(`SELECT avatar FROM users WHERE id = $1`, [userId]);
    const oldAvatar = cur.rows[0]?.avatar;

    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = safeImageExt(req.file.originalname, req.file.mimetype);
    const filename = `avatar-${uniqueSuffix}${ext}`;

    let avatarUrl = null;
    if (getSupabase()) {
      const uploaded = await uploadFile(UPLOAD_BUCKET, `avatars/${filename}`, req.file.buffer, req.file.mimetype || 'image/jpeg');
      avatarUrl = uploaded.url;
    } else {
      fs.writeFileSync(path.join(uploadDir, filename), req.file.buffer);
      avatarUrl = `/uploads/${filename}`;
    }

    const result = await pool.query(
      `UPDATE users SET avatar = $1, updated_at = NOW() WHERE id = $2 RETURNING id, username, display_name, avatar`,
      [avatarUrl, userId]
    );

    if (result.rowCount === 0) return res.status(404).json({ message: 'User not found' });
    await removeOldAvatarFile(oldAvatar);
    res.json({ ok: true, avatar: avatarUrl, user: result.rows[0] });
  } catch (err) {
    console.error('[ACCOUNT] Avatar upload error:', err);
    res.status(500).json({ message: err.message || 'Avatar upload failed' });
  }
});

// DELETE /account/avatar — Remove profile image
router.delete('/avatar', auth, requireNotBanned, async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const cur = await pool.query(`SELECT avatar FROM users WHERE id = $1`, [userId]);
    const oldAvatar = cur.rows[0]?.avatar;

    const result = await pool.query(
      `UPDATE users SET avatar = NULL, updated_at = NOW() WHERE id = $1 RETURNING id, username, display_name, avatar`,
      [userId]
    );

    if (result.rowCount === 0) return res.status(404).json({ message: 'User not found' });

    await removeOldAvatarFile(oldAvatar);

    res.json({ ok: true, avatar: null, user: result.rows[0] });
  } catch (err) {
    console.error('[ACCOUNT] Avatar deletion error:', err);
    res.status(500).json({ message: err.message || 'Avatar deletion failed' });
  }
});

router.post('/avatar/remove', auth, requireNotBanned, async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const cur = await pool.query(`SELECT avatar FROM users WHERE id = $1`, [userId]);
    const oldAvatar = cur.rows[0]?.avatar;

    const result = await pool.query(
      `UPDATE users SET avatar = NULL, updated_at = NOW() WHERE id = $1 RETURNING id, username, display_name, avatar`,
      [userId]
    );

    if (result.rowCount === 0) return res.status(404).json({ message: 'User not found' });

    await removeOldAvatarFile(oldAvatar);

    res.json({ ok: true, avatar: null, user: result.rows[0] });
  } catch (err) {
    console.error('[ACCOUNT] Avatar remove error:', err);
    res.status(500).json({ message: err.message || 'Avatar removal failed' });
  }
});

// PATCH /account/profile
router.patch(
  "/profile",
  auth,
  requireNotBanned,
  validate(schemas.updateProfile),
  async (req, res) => {
    try {
      const userId = req.user?.id || req.user?.sub || req.user?.userId;

      const { BOT_NAMES } = require('../socket/spinBot');

      // Zod has already validated and sanitized req.body
      const { username, display_name, avatar, age, gender } = req.body;
      if (!username && display_name === undefined && avatar === undefined && age === undefined && gender === undefined) {
        return res.status(400).json({ message: "No data provided" });
      }

      const existingRes = await pool.query(
        `SELECT username, display_name, new_user, raw_user_meta_data FROM users WHERE id = $1 LIMIT 1`,
        [userId]
      );
      if (!existingRes.rows.length) return res.status(404).json({ message: "User not found" });
      const existingUser = existingRes.rows[0];
      const existingMeta = typeof existingUser.raw_user_meta_data === 'string'
        ? (() => { try { return JSON.parse(existingUser.raw_user_meta_data) || {}; } catch { return {}; } })()
        : (existingUser.raw_user_meta_data || {});
      const isCompletingNewProfile = !existingUser.username || !existingUser.display_name || Boolean(existingUser.new_user);

      if (isCompletingNewProfile) {
        const nextAge = age !== undefined ? age : existingMeta.age;
        const nextGender = gender !== undefined ? gender : existingMeta.gender;
        if (!nextAge || !nextGender) {
          return res.status(400).json({ message: "Age (18+) and gender are required to complete your profile" });
        }
      }

      if (username && BOT_NAMES.map(n => n.toLowerCase()).includes(String(username).toLowerCase())) {
        return res.status(400).json({ message: "Username is already taken" });
      }

      // Check whether migration 015 dedicated age/gender columns exist on users
      const colRes = await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name IN ('age', 'gender')`
      ).catch(() => ({ rows: [] }));
      const colSet = new Set(colRes.rows.map(r => r.column_name));

      // --- Build dynamic update ---
      const fields = [];
      const values = [];
      let idx = 1;

      if (username) {
        fields.push(`username = $${idx++}`);
        values.push(username);
      }
      if (display_name !== undefined) {
        fields.push(`display_name = $${idx++}`);
        values.push(display_name === '' ? null : display_name);
      }
      if (avatar !== undefined) {
        fields.push(`avatar = $${idx++}`);
        values.push(avatar);
      }
      if (age !== undefined && colSet.has('age')) {
        fields.push(`age = $${idx++}`);
        values.push(age);
      }
      if (gender !== undefined && colSet.has('gender')) {
        fields.push(`gender = $${idx++}`);
        values.push(gender);
      }
      if (age !== undefined || gender !== undefined) {
        const metaPatch = {};
        if (age !== undefined) metaPatch.age = age;
        if (gender !== undefined) metaPatch.gender = gender;
        fields.push(`raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || $${idx++}::jsonb`);
        values.push(JSON.stringify(metaPatch));
      }
      if (existingUser.new_user) {
        fields.push(`new_user = false`);
      }

      values.push(userId); // final placeholder for WHERE

      let query = `
        UPDATE users
        SET ${fields.join(", ")}, updated_at = NOW()
        WHERE id = $${idx}
        RETURNING id, username, display_name, avatar, raw_user_meta_data${colSet.has('age') ? ', age' : ''}${colSet.has('gender') ? ', gender' : ''};
      `;

      console.log("Executing query:", query, "with values:", values);
      let result;
      try {
        result = await pool.query(query, values);
      } catch (dbErr) {
        if (dbErr.code === '42703' && dbErr.message && dbErr.message.includes('updated_at')) {
          console.warn('[ACCOUNT] users.updated_at not present, falling back without updated_at');
          const fallbackQuery = `
            UPDATE users
            SET ${fields.join(", ")}
            WHERE id = $${idx}
            RETURNING id, username, display_name, avatar, raw_user_meta_data${colSet.has('age') ? ', age' : ''}${colSet.has('gender') ? ', gender' : ''};
          `;
          result = await pool.query(fallbackQuery, values);
        } else {
          throw dbErr;
        }
      }

      if (result.rowCount === 0) return res.status(404).json({ message: "User not found" });

      const updated = result.rows[0];
      const uMeta = typeof updated.raw_user_meta_data === 'string'
        ? (() => { try { return JSON.parse(updated.raw_user_meta_data) || {}; } catch { return {}; } })()
        : (updated.raw_user_meta_data || {});

      res.json({
        ok: true,
        user: {
          id: updated.id,
          username: updated.username,
          display_name: updated.display_name,
          avatar: updated.avatar,
          age: updated.age ?? uMeta.age ?? null,
          gender: updated.gender ?? uMeta.gender ?? null,
        }
      });
    } catch (err) {
      if (err.code === '23505' && err.constraint === 'users_username_key') {
        return res.status(400).json({ message: "Username is already taken" });
      }
      console.error("Profile update error:", err);
      res.status(500).json({ message: "Server error" });
    }
  }
);

// PATCH /account/settings
router.patch("/settings", auth, async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;
    const { soundMuted } = req.body;
    
    if (soundMuted === undefined) return res.status(400).json({ message: "No settings provided" });

    const result = await pool.query(`UPDATE users SET sound_muted = $1 WHERE id = $2 RETURNING id, sound_muted`, [Boolean(soundMuted), userId]);
    
    if (result.rowCount === 0) return res.status(404).json({ message: "User not found" });
    res.json({ ok: true, settings: result.rows[0] });
  } catch (e) {
    console.error("Settings update error:", e);
    res.status(500).json({ message: "Server error" });
  }
});

router.post('/history', auth, async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;
    const limit = parseInt(req.body.limit, 10) || 50;

    // NOTE: is_winner is computed on the backend to avoid UUID comparison
    // issues on the client (type mismatch, casing, etc.)
    const query = `
      SELECT 
        g.id,
        g.bet_amount,
        g.winner,
        g.status,
        g.created_at,
        g.finished_at,
        g.moves,
        ARRAY[g.player_x::text, g.player_o::text] AS players,
        ux.username AS px_name,
        uo.username AS po_name,
        ux.number   AS px_num,
        uo.number   AS po_num,
        ux.created_at AS player_x_created_at,
        uo.created_at AS player_o_created_at,
        -- Server-side win/loss flag: avoids UUID comparison bugs in client
        CASE
          WHEN g.winner IS NULL THEN 'abandoned'
          WHEN g.winner::text = $1::text THEN 'win'
          ELSE 'loss'
        END AS result
      FROM games g
      LEFT JOIN users ux ON g.player_x = ux.id
      LEFT JOIN users uo ON g.player_o = uo.id
      WHERE g.player_x = $1::uuid OR g.player_o = $1::uuid
      ORDER BY g.created_at DESC
      LIMIT $2;
    `;
    const values = [userId, limit];

    const dbResult = await pool.query(query, values);
    const formattedHistory = dbResult.rows.map(row => ({
      ...row,
      bet_amount: Number(row.bet_amount),
      // Expose clean boolean for frontend
      is_winner: row.result === 'win',
      is_abandoned: row.result === 'abandoned',
    }));

    res.json({ ok: true, history: formattedHistory });
  } catch (err) {
    console.error("History retrieval error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ─── GET /account/transactions ──────────────────────────────────────
// Returns unified financial activity: wallet deposits/withdrawals + game prize winnings
router.get('/transactions', auth, async (req, res) => {
  try {
    const userId = req.user.id;

    // Unified query: wallet_transactions (deposits, withdrawals, refunds, gifts)
    // UNION payment_transactions (XO match & Spin prizes)
    const result = await pool.query(`
      (
        SELECT
          id,
          tx_type::text AS tx_type,
          amount::numeric,
          status::text,
          provider::text AS bank,
          provider_ref::text AS tx_ref,
          meta::jsonb AS meta,
          created_at,
          CASE
            WHEN LOWER(tx_type::text) IN ('deposit')                              THEN 'deposit'
            WHEN LOWER(tx_type::text) IN ('withdraw_request', 'withdraw_settled') THEN 'withdrawal'
            WHEN LOWER(tx_type::text) IN ('refund')                               THEN 'deposit'
            WHEN LOWER(tx_type::text) IN ('gift')                                 THEN 'deposit'
            ELSE 'deposit'
          END::text AS normalized_type,
          NULL::text AS game_type
        FROM wallet_transactions
        WHERE user_id = $1
      )
      UNION ALL
      (
        SELECT
          id,
          type::text AS tx_type,
          amount::numeric,
          status::text,
          bank::text AS bank,
          tx_ref::text AS tx_ref,
          provider_payload::jsonb AS meta,
          created_at,
          'prize'::text AS normalized_type,
          CASE
            WHEN bank IN ('SPIN_PRIZE', 'SPIN_REFUND') THEN 'SPIN'
            ELSE 'XO'
          END::text AS game_type
        FROM payment_transactions
        WHERE user_id = $1
      )
      ORDER BY created_at DESC
      LIMIT 500
    `, [userId]);

    const transactions = result.rows.map(tx => ({
      id: tx.id,
      tx_type: tx.normalized_type,
      type: tx.normalized_type,
      amount: Number(tx.amount),
      status: (tx.status || 'pending').toLowerCase(),
      method: tx.bank || 'Chapa',
      ref: tx.tx_ref,
      createdAt: tx.created_at,
      game_type: tx.game_type || null,
    }));

    // Compute aggregate stats server-side
    // Ethiopia Time is UTC+3 (Africa/Addis_Ababa)
    const nowEAT = new Date(Date.now() + 3 * 3600 * 1000);
    const todayStrEAT = nowEAT.toISOString().slice(0, 10);

    let depCount = 0, depSum = 0;
    let witCount = 0, witSum = 0;
    let prizeCount = 0, prizeSum = 0;
    let successCount = 0;
    let todayDepSum = 0, todayWitSum = 0, todayCount = 0;

    for (const tx of transactions) {
      const isSuccess = ['success', 'completed', 'settled', 'paid'].includes(tx.status);
      if (isSuccess) successCount++;
      if (tx.type === 'deposit' && isSuccess) { depCount++; depSum += tx.amount; }
      if (tx.type === 'withdrawal' && isSuccess) { witCount++; witSum += tx.amount; }
      if (tx.type === 'prize' && isSuccess) { prizeCount++; prizeSum += tx.amount; }

      // Check if created today in Ethiopian Timezone (UTC+3)
      if (tx.createdAt) {
        const txDateEAT = new Date(new Date(tx.createdAt).getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10);
        if (txDateEAT === todayStrEAT) {
          todayCount++;
          if (tx.type === 'deposit' && isSuccess) todayDepSum += tx.amount;
          if (tx.type === 'withdrawal' && isSuccess) todayWitSum += tx.amount;
        }
      }
    }

    return res.json({
      ok: true,
      transactions,
      stats: {
        deposits: { count: depCount, total: depSum },
        withdrawals: { count: witCount, total: witSum },
        prizes: { count: prizeCount, total: prizeSum },
        net: depSum + prizeSum - witSum,
        successCount,
        today: {
          deposits: todayDepSum,
          withdrawals: todayWitSum,
          count: todayCount,
        },
      },
    });
  } catch (err) {
    console.error('[account] /transactions error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});


// PATCH /account/welcome-seen -> Refactored to "Claim Giveaway"
router.patch("/welcome-seen", auth, async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;

    // 1. Get current giveaway configuration
    const settingsRes = await pool.query(
      `SELECT key, value FROM global_settings WHERE key = ANY($1::text[])`,
      [[SETTING_KEYS.CURRENT_GIVEAWAY_VERSION, SETTING_KEYS.WELCOME_BONUS_AMOUNT, SETTING_KEYS.WELCOME_BONUS_ACTIVE]]
    );
    const config = {};
    for (const r of settingsRes.rows) config[r.key] = r.value;

    const currentVersion = Number(config.current_giveaway_version || 1);
    const bonusAmount = Number(config.welcome_bonus_amount || 10);
    const isActive = config.welcome_bonus_active === true || config.welcome_bonus_active === 'true';

    if (!isActive) {
      return res.status(403).json({ message: "Giveaway is currently inactive" });
    }

    // 2. Atomic check and update using a transaction or a single robust query
    // We update the user and wallet only if the user hasn't claimed the current version yet.
    const result = await pool.query(`
      WITH updated_user AS (
        UPDATE users 
        SET claimed_giveaway_version = $1
        WHERE id = $2 AND (claimed_giveaway_version IS NULL OR claimed_giveaway_version < $1)
        RETURNING id
      )
      UPDATE wallets
      SET bonus_balance = COALESCE(bonus_balance, 0) + $3, available_balance = COALESCE(available_balance, 0) + $3
      WHERE user_id IN (SELECT id FROM updated_user)
      RETURNING user_id;
    `, [currentVersion, userId, bonusAmount]);

    if (result.rowCount === 0) {
      // Either user doesn't exist or already claimed this version
      return res.status(400).json({ message: "Giveaway already claimed or user not found" });
    }

    // 3. Log the bonus
    await pool.query(
      `INSERT INTO bonus_logs (user_id, amount, reason) VALUES ($1, $2, $3)`,
      [userId, bonusAmount, `Giveaway v${currentVersion} Claimed`]
    ).catch(err => console.error('[BONUS_LOG] Claim log error:', err));

    // Audit trail: record in wallet_transactions for reconciliation
    await pool.query(`
      INSERT INTO wallet_transactions (user_id, tx_type, amount, status, provider, meta, idempotency_key)
      VALUES ($1, 'GIFT', $2, 'COMPLETED', 'GIVEAWAY_CLAIM', $3, $4)
      ON CONFLICT (user_id, idempotency_key) DO NOTHING
    `, [userId, bonusAmount, JSON.stringify({ version: currentVersion }), `GIVEAWAY_V${currentVersion}_${userId}`])
    .catch(err => console.error('[WALLET_TX] Giveaway claim tx log error:', err));

    res.json({ ok: true, amount: bonusAmount, version: currentVersion });
  } catch (e) {
    console.error("Giveaway claim error:", e);
    res.status(500).json({ message: "Server error" });
  }
});

let _accountGlobalConfigCache = { data: null, expiresAt: 0 };
const ACCOUNT_CONFIG_TTL_MS = 15_000;

async function getGlobalAccountConfig() {
  const now = Date.now();
  if (_accountGlobalConfigCache.data && now < _accountGlobalConfigCache.expiresAt) {
    return _accountGlobalConfigCache.data;
  }

  const settingsPromise = pool.query(
    `SELECT key, value FROM global_settings WHERE key = ANY($1::text[])`,
    [[
      SETTING_KEYS.CURRENT_GIVEAWAY_VERSION,
      SETTING_KEYS.WELCOME_BONUS_ACTIVE,
      SETTING_KEYS.WELCOME_BONUS_AMOUNT,
      SETTING_KEYS.REFERRAL_ENABLED,
      SETTING_KEYS.ROOMS_LOCKED,
    ]]
  );
  const popupPromise = pool.query(`
    SELECT image_url, display_duration, expires_at, is_active 
    FROM promo_popups 
    WHERE is_active = true 
    ORDER BY created_at DESC 
    LIMIT 1
  `);
  const pendingPromise = pool.query(`
    SELECT 1 FROM leaderboard_snapshots 
    WHERE prize_status = 'pending' 
    LIMIT 1
  `).then(r => r.rows.length > 0).catch((e) => {
    console.warn('[CONFIG] Error fetching pending snapshot flag:', e.message);
    return false;
  });

  const [settingsRes, popupRes, payoutPending] = await Promise.all([
    settingsPromise,
    popupPromise,
    pendingPromise,
  ]);

  const config = {};
  for (const r of settingsRes.rows) {
    // Postgres jsonb might already be parsed depending on driver, but we'll be safe
    config[r.key] = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
  }

  const payload = {
    config,
    promoPopupConfig: popupRes.rows.length > 0 ? popupRes.rows[0] : null,
    payoutPending,
  };
  _accountGlobalConfigCache = { data: payload, expiresAt: now + ACCOUNT_CONFIG_TTL_MS };
  return payload;
}

async function fetchUserPreviousWeekWin(userId) {
  if (!userId) return null;
  try {
    const lastSnapshotRes = await pool.query(`
      SELECT id, rank, prize_amount, week_start, week_end 
      FROM leaderboard_snapshots 
      WHERE user_id = $1 AND prize_status = 'approved' AND rank <= 3
      ORDER BY week_start DESC 
      LIMIT 1
    `, [userId]);

    if (lastSnapshotRes.rows.length > 0) {
      const snap = lastSnapshotRes.rows[0];
      return {
        snapshotId: snap.id,
        rank: Number(snap.rank),
        prize: Number(snap.prize_amount),
        weekStart: snap.week_start,
        weekEnd: snap.week_end
      };
    }
  } catch (e) {
    console.warn('[CONFIG] Error fetching last week win snapshot:', e.message);
  }
  return null;
}

// GET /account/config -> Returns public/user-level settings
router.get("/config", auth, async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.sub || req.user?.userId;

    const [{ config, promoPopupConfig, payoutPending }, previousWeekWin] = await Promise.all([
      getGlobalAccountConfig(),
      fetchUserPreviousWeekWin(userId),
    ]);
    
    // Cache for 60s — this endpoint is called from 3 UI locations on every page load
    // and the data (giveaway version, rooms_locked, etc.) changes very rarely.
    res.set('Cache-Control', 'private, max-age=60');
    res.json({
      ok: true,
      current_giveaway_version: Number(config.current_giveaway_version || 1),
      welcome_bonus_active: config.welcome_bonus_active === true || config.welcome_bonus_active === 'true',
      welcome_bonus_amount: Number(config.welcome_bonus_amount || 10),
      referral_enabled: config.referral_enabled !== false && config.referral_enabled !== 'false', // default true if not set
      promo_popup_config: promoPopupConfig,
      previousWeekWin,
      payoutPending,
      rooms_locked: config.rooms_locked === true || config.rooms_locked === 'true' // default false if not set
    });
  } catch (e) {
    console.error("Config fetch error:", e);
    res.status(500).json({ message: "Server error" });
  }
});


// GET /account/bonus-logs -> Returns user's bonus history & admin edits
router.get('/bonus-logs', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await pool.query(`
      SELECT amount, reason, created_at FROM (
        SELECT amount, reason, created_at 
        FROM bonus_logs 
        WHERE user_id = $1 
        UNION ALL 
        SELECT amount, 'Admin Balance Edit' as reason, created_at 
        FROM wallet_transactions 
        WHERE user_id = $1 
          AND tx_type::text IN ('ADMIN_CREDIT', 'GIFT') 
          AND status = 'COMPLETED'
      ) combined_logs
      ORDER BY created_at DESC 
      LIMIT 100
    `, [userId]);

    return res.json({
      ok: true,
      logs: result.rows.map(log => ({
        amount: Number(log.amount),
        reason: log.reason,
        created_at: log.created_at
      }))
    });
  } catch (err) {
    console.error('[account] /bonus-logs error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /account/redeem-code -> Redeem promocode (transactional + race-safe)
router.post('/redeem-code', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { code } = req.body;

    if (!code || typeof code !== 'string' || code.trim().length < 3) {
      return res.status(400).json({ error: 'Invalid code format' });
    }

    const cleanCode = code.trim().toUpperCase();

    const out = await withTx(async (client) => {
      // 1) Lock active promocode row
      const codeRes = await client.query(
        `SELECT * FROM promocodes
         WHERE UPPER(code) = $1
           AND (is_active IS NULL OR is_active = true)
           AND (starts_at IS NULL OR starts_at <= NOW())
           AND (expires_at IS NULL OR expires_at >= NOW())
         FOR UPDATE`,
        [cleanCode]
      );

      if (codeRes.rows.length === 0) {
        throw Object.assign(new Error('Invalid or expired code'), { status: 400 });
      }

      const promocode = codeRes.rows[0];
      const amount = Math.floor(Number(promocode.amount ?? promocode.reward_amount ?? 0));
      if (!Number.isFinite(amount) || amount <= 0) {
        throw Object.assign(new Error('Invalid promocode amount'), { status: 400 });
      }

      // 2) Check usage_limit inside the transaction while promo row is locked
      if (promocode.usage_limit !== null && promocode.usage_limit !== undefined && Number(promocode.usage_limit) > 0) {
        const claimCountRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM promocode_claims WHERE promo_id = $1`,
          [promocode.id]
        );
        if ((claimCountRes.rows[0]?.cnt || 0) >= Number(promocode.usage_limit)) {
          throw Object.assign(new Error('Code usage limit reached'), { status: 400 });
        }
      }

      // 3) Atomic claim insert guarded by UNIQUE (promo_id, user_id)
      const claimInsert = await client.query(
        `INSERT INTO promocode_claims (promo_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (promo_id, user_id) DO NOTHING
         RETURNING id`,
        [promocode.id, userId]
      );
      if (claimInsert.rowCount === 0) {
        throw Object.assign(new Error('Code already redeemed'), { status: 400 });
      }

      // 4) Ledger-first credit with deterministic idempotency key PROMO_<promoId>_<userId>
      await client.query(`SELECT fn_wallet_ensure($1::uuid)`, [userId]);
      const idempotencyKey = `PROMO_${promocode.id}_${userId}`;
      const { inserted } = await ledgerFirstCredit(client, {
        userId,
        txType: 'BONUS',
        amount,
        status: 'COMPLETED',
        idempotencyKey,
        provider: 'PROMOCODE',
        meta: { promocodeId: promocode.id, code: cleanCode, title: promocode.title || null },
      });
      if (!inserted) {
        throw Object.assign(new Error('Code already redeemed'), { status: 400 });
      }

      await client.query(
        `UPDATE wallets
         SET available_balance = available_balance + $1,
             bonus_balance = COALESCE(bonus_balance, 0) + $1,
             updated_at = now()
         WHERE user_id = $2`,
        [amount, userId]
      );

      await client.query(
        `UPDATE promocodes SET usage_count = COALESCE(usage_count, 0) + 1 WHERE id = $1`,
        [promocode.id]
      );

      await client.query(
        `INSERT INTO bonus_logs (user_id, amount, reason) VALUES ($1, $2, $3)`,
        [userId, amount, promocode.title || `Promocode: ${cleanCode}`]
      );

      return { amount };
    });

    return res.json({ ok: true, amount: out.amount });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[account] /redeem-code error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.invalidateAccountConfigCache = () => {
  _accountGlobalConfigCache = { data: null, expiresAt: 0 };
};

module.exports = router;

