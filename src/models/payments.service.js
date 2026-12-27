const crypto = require("crypto");
const { pool, withTx } = require("../db/index.js");
const { SQL } = require("./payments.sql.js");
const { ledgerFirstCredit } = require("./ledgerFirstCredit.js");
const { initChapaDeposit, initChapaPayout } = require("./Chapa.js");
const { CHAPA } = require("../env.js");
const { sendDepositSMS, sendWithdrawalSMS } = require("../utils/sms.js");

function hash20(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 20);
}

function makeIdempotencyKey(prefix, userId, anchor) {
  // same input -> same key (good for webhooks)
  return `${prefix}:${userId}:${hash20(`${userId}:${anchor}`)}`;
}

// ----------- Deposit (init) -----------
// payments.service.js
async function initDeposit({ userId, phoneNumber, amount, provider, clientRef, username, email, returnUrl, isWeb }) {
  return withTx(async (client) => {
    let paymentData = null;
    try {
      await client.query(SQL.ensureWallet, [userId]);

      const amountEtb = Math.round(Number(amount));

      if (!amountEtb || amountEtb < 10) {
        const err = new Error("Minimum deposit is 10 ETB");
        err.status = 400;
        throw err;
      }
      if (amountEtb > 100000) {
        const err = new Error("Maximum deposit is 100,000 ETB");
        err.status = 400;
        throw err;
      }

      // PENDING deposit, no idempotency needed here
      const { rows } = await client.query(SQL.applyTx, [
        userId,
        "DEPOSIT",
        amountEtb,
        "PENDING",
        crypto.randomUUID(), // internal only
        "CHAPA",
        null,
        { isWeb },
      ]);

      paymentData = rows[0];
      const callbackUrl = CHAPA.callbackUrl || 'https://xo-backend-production-03f5aa90.up.railway.app/payments/webhook';

      const deposit = await initChapaDeposit(
        paymentData.tx_id,
        amount,
        phoneNumber,
        provider,
        callbackUrl,
        '', // use default secret from env
        { id: userId, username, email },
        returnUrl
      );

      const url = (deposit && deposit.data && deposit.data.checkout_url) || null;

      return { txId: paymentData.tx_id, checkout_url: url };
    } catch (err) {
      // Surface Chapa's actual error message for easier debugging
      const chapaMsg = String(err.response?.message || err.response?.data?.message || err.message || '');
      console.error("[ERROR] initDeposit failure:", chapaMsg, err.response || '');

      const isAuthError = err.status === 401 || chapaMsg.includes('Invalid API Key') || chapaMsg.includes("can't accept payments");
      const errorInfo = new Error(
        isAuthError
          ? 'Payment gateway authentication failed (Chapa 401). Please check Chapa API key configuration.'
          : `Deposit service error: ${chapaMsg || 'Failed to initialize deposit'}`
      );
      errorInfo.status = isAuthError ? 502 : (err.status || 400);
      throw errorInfo;
    }
  });
}


// ----------- Deposit (complete via webhook) -----------
// payments.service.js
async function completeDeposit(txIdOrRef, provider, realReference = null) {
  return withTx(async (client) => {
    // 1) Find the deposit tx row using txIdOrRef (which is our internal UUID sent to Chapa as tx_ref)
    const found = await client.query(SQL.findDepositTxByProviderRef, [provider, txIdOrRef]);
    const txRow = found.rows[0];

    if (!txRow) {
      throw new Error(`Deposit tx not found for providerRef=${txIdOrRef}`);
    }

    const txId = txRow.id; // internal UUID primary key
    const userId = txRow.user_id;
    const txRef = txRow.tx_id; // the UUID we sent to Chapa
    const currentStatus = txRow.status;

    // IDEMPOTENCY: If already completed, don't throw, just return success
    if (currentStatus === 'COMPLETED' || currentStatus === 'success') {
      console.log(`[WEBHOOK] Idempotency triggered: Transaction ${txId} already COMPLETED.`);
      const walletRes = await client.query(SQL.getWalletByUserId, [userId]);
      return { txId: txId, wallet: walletRes.rows[0], alreadyCompleted: true };
    }

    console.log(`[WEBHOOK] Processing txId: ${txId} for userId: ${userId} (tx_ref: ${txRef}) | New Ref: ${realReference || 'N/A'}`);

    // 2. Mark the transaction as COMPLETED & Store the REAL provider reference
    // We use realReference if provided, otherwise fallback to provider (e.g. 'CHAPA') which is old behaviour
    const referenceToStore = realReference || provider;
    const markRes = await client.query(SQL.markTxCompletedById, [txId, referenceToStore, null]);
    if (markRes.rowCount === 0) {
      console.log(`[WEBHOOK] Idempotency triggered on update: Transaction ${txId} already settled.`);
      const walletRes = await client.query(SQL.getWalletByUserId, [userId]);
      return { txId: txId, wallet: walletRes.rows[0], alreadyCompleted: true };
    }
    console.log(`[WEBHOOK] Transaction ${txId} marked as COMPLETED with ref: ${referenceToStore}`);

    // 3. Apply the balance using the tx_id (UUID we sent Chapa, used as idempotency key in fn)
    await client.query(SQL.applyExistingTx, [txRef || txId]);
    console.log(`[WEBHOOK] Balance applied to userId: ${userId} via txRef: ${txRef || txId}`);

    // 4) Fetch wallet by userId
    const walletRes = await client.query(SQL.getWalletByUserId, [userId]);
    const finalBalance = walletRes.rows[0]?.available_balance;
    console.log(`[WEBHOOK] Final Available Balance for userId ${userId}: ${finalBalance}`);

    return { txId: txId, wallet: walletRes.rows[0] };
  });
}



// ----------- Prize / Won money (available + withdrawable) -----------
async function creditPrize({ userId, amount, meta }) {
  console.warn('prize called')
  const sourceRef = (meta && meta.sourceRef) || crypto.randomUUID();
  const idem = makeIdempotencyKey("PRIZE", userId, sourceRef);

  console.log(userId, amount)
  return withTx(async (client) => {
    try {

      const { rows } = await client.query(SQL.applyTx, [
        userId,
        "PRIZE",
        Number(amount),
        "COMPLETED",
        idem,
        null,
        sourceRef,
        meta || {},
      ]);

      const walletRes = await client.query(SQL.getWallet, [userId]);
      console.warn('prize finished')
      return { txId: rows[0].tx_id, wallet: walletRes.rows[0] };
    } catch (err) {
      console.warn(err)
      throw new Error("crediting prize failed");
    }
  });
}

// ----------- Withdraw request (reserve funds immediately) -----------
async function requestWithdraw({ userId, phoneNumber, amount, payoutMethod, payoutDestination }) {
  const amountEtb = Math.round(Number(amount));

  // Validation
  if (!amountEtb || amountEtb < 10) {
    const err = new Error("Minimum withdrawal is 10 ETB");
    err.status = 400;
    throw err;
  }
  if (amountEtb > 25000) {
    const err = new Error("Maximum withdrawal is 25,000 ETB");
    err.status = 400;
    throw err;
  }
  if (!payoutMethod || !payoutDestination) {
    const err = new Error("Payout method and destination (phone) are required");
    err.status = 400;
    throw err;
  }

  const anchor = `${payoutMethod}:${payoutDestination}:${amountEtb}:${Date.now()}`;
  const idem = makeIdempotencyKey("WREQ", userId, anchor);

  // STEP 1: Reserve funds in DB (committed immediately, separate from Chapa)
  const { reserveTxId, withdrawRequest, wallet, requiresManualReview, reviewReason } = await withTx(async (client) => {
    await client.query(SQL.ensureWallet, [userId]);

    // 1) Verify user has played at least one match
    const { rows: gameCountRows } = await client.query(
      `SELECT COUNT(*) AS total FROM games WHERE player_x = $1 OR player_o = $1`,
      [userId]
    );
    const totalGames = Number(gameCountRows[0]?.total || 0);

    if (totalGames === 0) {
      const err = new Error("You need to play at least one game to enable withdraw");
      err.status = 400;
      throw err;
    }

    // 2) Check balance — ONLY withdrawable_balance counts (bonus is free leverage, not withdrawable)
    const walletCheck = await client.query(SQL.getWalletForUpdate, [userId]);
    const walletData = walletCheck.rows[0];
    const withdrawable = Number(walletData?.withdrawable_balance || 0);

    if (withdrawable < amountEtb) {
      const err = new Error("Insufficient withdrawable balance.");
      err.status = 400;
      throw err;
    }

    // AML & Security Rules — only the auto-payout threshold matters
    const settingsRes = await client.query(`SELECT key, value FROM global_settings WHERE key IN ('is_manual_approval_enabled', 'auto_payout_threshold')`);
    let manualApproval = false;
    let autoPayoutLimit = 2000;

    settingsRes.rows.forEach(r => {
      if (r.key === 'is_manual_approval_enabled') manualApproval = (r.value === true || r.value === 'true');
      if (r.key === 'auto_payout_threshold') autoPayoutLimit = Number(r.value);
    });

    let requiresManualReview = false;
    let reviewReason = [];

    if (manualApproval && amountEtb > autoPayoutLimit) {
      requiresManualReview = true;
      reviewReason.push(`Exceeds auto-payout limit (${amountEtb} > ${autoPayoutLimit})`);
    }

    const initialStatus = requiresManualReview ? "PENDING_MANUAL" : "PENDING";

    const txRes = await client.query(SQL.applyTx, [
      userId,
      "WITHDRAW_REQUEST",
      amountEtb,
      initialStatus,
      idem,
      null,
      null,
      { payoutMethod, payoutDestination, reviewReason: reviewReason.join(' | ') },
    ]);

    const reserveTxId = txRes.rows[0].tx_id;

    // IMMEDIATELY reserve/lock funds — deduct from available AND withdrawable (no bonus touched)
    await client.query(`
      UPDATE wallets 
      SET available_balance = available_balance - $1, 
          withdrawable_balance = withdrawable_balance - $1
      WHERE user_id = $2
    `, [amountEtb, userId]);

    await client.query(`UPDATE wallet_transactions SET applied_at = now() WHERE id = $1`, [reserveTxId]);

    const reqRes = await client.query(SQL.createWithdrawRequest, [
      userId,
      amountEtb,
      payoutMethod,
      payoutDestination,
      reserveTxId,
    ]);

    const walletRes = await client.query(SQL.getWallet, [userId]);
    return { reserveTxId, withdrawRequest: reqRes.rows[0], wallet: walletRes.rows[0], requiresManualReview, reviewReason };
  });

  // STEP 2: Attempt Chapa payout OUTSIDE the DB transaction
  if (requiresManualReview) {
    console.log(`[WITHDRAW] Marked PENDING_MANUAL for ${userId}. Reasons: ${reviewReason.join(', ')}`);
    return { withdrawRequest, wallet, chapaStatus: 'pending_manual', checkout_url: null, reviewReason };
  }

  let chapaStatus = 'pending_manual';
  let checkout_url = null;
  const cleanDestination = String(payoutDestination).replace(/\D/g, "");

  // Auto-format Ethiopian phone numbers (09xx → 2519xx, 07xx → 2517xx)
  let formattedDestination = cleanDestination;
  if (formattedDestination.startsWith("09") && formattedDestination.length === 10) {
    formattedDestination = "2519" + formattedDestination.slice(2);
  } else if (formattedDestination.startsWith("07") && formattedDestination.length === 10) {
    formattedDestination = "2517" + formattedDestination.slice(2);
  }
  const finalDestination = formattedDestination.length >= 7 ? formattedDestination : "251900000000";

  try {
    const chapaRes = await initChapaPayout(
      reserveTxId,          // tx_ref (UUID)
      amountEtb,            // amount in ETB
      finalDestination,     // account_number (phone/account)
      payoutMethod,         // bank key (e.g. TELEBIRR, CBE_BIRR)
      "XO ET User",         // account_name
      undefined             // use default CHAPA.secret from env
    );
    chapaStatus = 'submitted';
    if (chapaRes?.data?.checkout_url) {
      checkout_url = chapaRes.data.checkout_url;
    }

    // NOTE: Chapa 'success' only means transfer was QUEUED, not delivered.
    // Trigger an immediate verification check after a short delay (8s)
    // so the user doesn't wait for the next cron cycle.
    setTimeout(async () => {
      try {
        const { verifyPendingPayouts } = require('../cron/verifyPendingPayouts');
        await verifyPendingPayouts();
      } catch (e) { console.error('[WITHDRAW] Immediate verify failed:', e.message); }
    }, 8000);
  } catch (chapaErr) {
    const chapaMsg = String(chapaErr?.response?.message || chapaErr?.message || '');
    console.error('[WITHDRAW] Chapa payout failed:', chapaErr?.response || chapaErr?.message);

    const { classifyChapaInitError } = require('./classifyChapaInitError');
    const { settleWithdrawal } = require('./settleWithdrawal');
    const { classification, alert, reason } = classifyChapaInitError(chapaErr);

    // Write system alert for auth errors (affects all payouts)
    if (alert === 'CHAPA_AUTH') {
      try {
        await pool.query(
          `INSERT INTO system_alerts (event_type, details, severity)
           VALUES ($1, $2::jsonb, 'critical')`,
          ['CHAPA_AUTH', JSON.stringify({ reason, userId, amount: amountEtb })]
        );
      } catch (_) { /* system_alerts table may not exist yet */ }
    }

    if (classification === 'definitive') {
      // Chapa explicitly rejected — safe to refund immediately
      const result = await settleWithdrawal(reserveTxId, 'FAILED', {
        reason,
        provider: 'SYSTEM_AUTO_REFUND',
        meta: { chapa_error: chapaMsg.slice(0, 200) }
      });

      if (!result.settled) {
        console.warn('[WITHDRAW] settleWithdrawal did not settle (already processed?):', reserveTxId);
      }

      // Throw to the frontend so it shows the error
      const isInsufficient = chapaMsg.toLowerCase().includes('insufficient') || chapaMsg.toLowerCase().includes('balance');
      const e = new Error(isInsufficient ? 'CHAPA_INSUFFICIENT_BALANCE' : 'CHAPA_INVALID_ACCOUNT');
      e.status = isInsufficient ? 503 : 422;
      throw e;
    }

    // Ambiguous: leave PENDING, let the cron verify by reference
    console.warn(`[WITHDRAW] Ambiguous Chapa error for TX ${reserveTxId} — leaving PENDING for cron. Reason: ${reason}`);
    chapaStatus = 'pending_manual';
  }

  return { withdrawRequest, wallet, chapaStatus, checkout_url };
}

// ----------- Giveaway / Promo Code Redemption -----------
async function redeemPromoCode({ userId, code }) {
  const cleanCode = String(code).toUpperCase().trim();

  try {
    return await withTx(async (client) => {
      // 1) Find active giveaway by promo code
      const giveawayRes = await client.query(`
        SELECT * FROM giveaways 
        WHERE UPPER(promo_code) = $1 
          AND status = 'ACTIVE' 
          AND type = 'PROMOCODE'
          AND (starts_at IS NULL OR starts_at <= now())
          AND (ends_at IS NULL OR ends_at >= now())
        FOR UPDATE
      `, [cleanCode]);

      const giveaway = giveawayRes.rows[0];
      if (!giveaway) throw new Error("INVALID_CODE");

      // 2) Check usage_limit inside the locked transaction
      const meta = giveaway.metadata || {};
      const usageLimit = giveaway.usage_limit ?? meta.usage_limit;
      if (usageLimit !== null && usageLimit !== undefined && Number(usageLimit) > 0) {
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM giveaway_claims WHERE giveaway_id = $1`,
          [giveaway.id]
        );
        if ((countRes.rows[0]?.cnt || 0) >= Number(usageLimit)) {
          throw new Error("USAGE_LIMIT_REACHED");
        }
      }

      // 3) Targeted checks from metadata
      if (meta.target === 'NEW_USER') {
        const { rows } = await client.query(`SELECT COUNT(*) AS total FROM games WHERE player_x = $1 OR player_o = $1`, [userId]);
        if (Number(rows[0].total) > 0) throw new Error("ONLY_FOR_NEW_USERS");
      }

      const amount = Math.floor(Number(giveaway.amount));
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("INVALID_CODE");

      // 4) Check & insert claim row atomically (ON CONFLICT DO NOTHING)
      const usageRes = await client.query(`SELECT 1 FROM giveaway_claims WHERE giveaway_id = $1 AND user_id = $2`, [giveaway.id, userId]);
      if (usageRes.rowCount > 0) throw new Error("ALREADY_REDEEMED");

      const claimInsert = await client.query(
        `INSERT INTO giveaway_claims (giveaway_id, user_id, amount)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [giveaway.id, userId, amount]
      );
      if (claimInsert.rowCount === 0) throw new Error("ALREADY_REDEEMED");

      // 5) Ledger-first credit using PROMO_<giveawayId>_<userId>
      await client.query(SQL.ensureWallet, [userId]);
      const idem = `PROMO_${giveaway.id}_${userId}`;
      const { inserted } = await ledgerFirstCredit(client, {
        userId,
        txType: "BONUS",
        amount,
        status: "COMPLETED",
        idempotencyKey: idem,
        provider: "GIVEAWAY",
        meta: { giveawayId: giveaway.id, code: cleanCode, title: giveaway.title || `Promocode: ${cleanCode}` },
      });
      if (!inserted) throw new Error("ALREADY_REDEEMED");

      await client.query(
        `UPDATE wallets
         SET available_balance = available_balance + $1,
             bonus_balance = COALESCE(bonus_balance, 0) + $1,
             updated_at = now()
         WHERE user_id = $2`,
        [amount, userId]
      );

      // 6) Add to bonus_logs for the frontend tracking list
      await client.query(`
        INSERT INTO bonus_logs (user_id, amount, reason)
        VALUES ($1, $2, $3)
      `, [userId, amount, giveaway.title || `Promocode: ${cleanCode}`]);

      return { amount, code: cleanCode, title: giveaway.title };
    });
  } catch (err) {
    // Let the route handler log specific errors as needed
    throw err;
  }
}

/**
 * Automatically applies active 'NEW_USER' giveaways to a user.
 * Usually called during or right after registration.
 */
async function applyNewUserGiveaways(userId) {
  return withTx(async (client) => {
    // 0) Ensure wallet row exists before locking
    await client.query(`INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [userId]);

    // 🔒 Lock the user's wallet row to prevent race conditions
    await client.query(`SELECT 1 FROM wallets WHERE user_id = $1 FOR UPDATE`, [userId]);

    // Check if they already claimed the current global giveaway version
    const settingsRes = await client.query(`
      SELECT key, value FROM global_settings 
      WHERE key IN ('current_giveaway_version', 'welcome_bonus_amount', 'welcome_bonus_active')
    `).catch(() => ({ rows: [] }));

    const config = {};
    for (const r of settingsRes.rows) {
      let val = r.value;
      if (typeof val === 'string') {
        try { val = JSON.parse(val); } catch (_) {}
      }
      config[r.key] = val;
    }

    // Default to active unless explicitly disabled ('false' / false / 0)
    const isBonusActive = config.welcome_bonus_active === undefined 
      ? true 
      : (config.welcome_bonus_active === 'true' || config.welcome_bonus_active === true || config.welcome_bonus_active === '1' || config.welcome_bonus_active === 1);

    if (!isBonusActive) {
      return;
    }

    const currentVersion = Number(config.current_giveaway_version || 1);
    const amount = Number(config.welcome_bonus_amount || 10);

    // Check if user already claimed this version
    const userRes = await client.query(
      `SELECT claimed_giveaway_version FROM users WHERE id = $1`,
      [userId]
    );
    if (!userRes.rows.length) return;

    const userVersion = Number(userRes.rows[0].claimed_giveaway_version || 0);
    if (userVersion >= currentVersion) return; // Already claimed

    // Apply the bonus by updating the user's claimed version
    await client.query(`
      UPDATE users 
      SET claimed_giveaway_version = $1
      WHERE id = $2
    `, [currentVersion, userId]);

    const idem = makeIdempotencyKey("GIVEAWAY_AUTO", userId, currentVersion);

    // Apply to wallet transaction ledger
    try {
      await client.query(SQL.applyTx, [
        userId,
        "GIFT",
        amount,
        "COMPLETED",
        idem,
        "GIVEAWAY",
        "Welcome Bonus",
        { version: currentVersion, type: 'AUTO_NEW_USER' }
      ]);
    } catch (applyErr) {
      console.warn('[GIVEAWAY] fn_wallet_apply_tx fallback:', applyErr.message);
      await client.query(`
        UPDATE wallets 
        SET available_balance = COALESCE(available_balance, 0) + $1,
            updated_at        = now()
        WHERE user_id = $2
      `, [amount, userId]);
    }

    // Update ONLY bonus_balance because available_balance is already incremented by fn_wallet_apply_tx / fallback
    await client.query(`
      UPDATE wallets 
      SET bonus_balance     = COALESCE(bonus_balance, 0) + $1,
          updated_at        = now()
      WHERE user_id = $2
    `, [amount, userId]);

    // Add to bonus_logs for the frontend tracking list
    await client.query(`
      INSERT INTO bonus_logs (user_id, amount, reason)
      VALUES ($1, $2, $3)
    `, [userId, amount, 'New User Welcome Bonus']).catch(e => console.warn('[GIVEAWAY] bonus_logs insert notice:', e.message));

    console.log(`[GIVEAWAY] Auto-applied Welcome Bonus (${amount} ETB) to user ${userId}`);
  });
}

module.exports = {
  initDeposit,
  completeDeposit,
  creditPrize,
  requestWithdraw,
  redeemPromoCode,
  applyNewUserGiveaways,
  // exporting helpers is optional; remove if you don't want them public
  makeIdempotencyKey,
  hash20,
};
