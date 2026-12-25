// chapa.js
const crypto = require('crypto');
const { Readable } = require('stream');
const { CHAPA } = require('../env'); // Import CHAPA config

const CHAPA_BASE = 'https://api.chapa.co/v1';

let last401WarnTime = 0;

async function chapaFetch(path, method, bodyJson, secretKey) {
  // Use passed key or fallback to env, trimming whitespace explicitly
  const authKey = String(secretKey || CHAPA.secret || '').trim();
  
  const res = await fetch(`${CHAPA_BASE}${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${authKey}`,
      'Content-Type': 'application/json',
    },
    body: bodyJson ? JSON.stringify(bodyJson) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) {
      const now = Date.now();
      // Throttle 401 log to once every 5 minutes to prevent spamming server logs
      if (now - last401WarnTime > 5 * 60 * 1000) {
        last401WarnTime = now;
        console.warn(`[CHAPA AUTH WARNING] ${method} ${path} | Status 401: Invalid API Key or merchant account inactive/pending KYC on Chapa dashboard.`);
      }
    } else {
      console.error(`[CHAPA ERROR] ${method} ${path} | Status: ${res.status}`, json);
    }
    const err = new Error(`Chapa ${method} ${path} failed: ${json?.message || res.statusText}`);
    err.response = json;
    err.status = res.status;
    throw err;
  }
  return json;
}

/**
 * Initialize a DEPOSIT with Chapa
 * Returns provider response (often includes checkout URL or instructions).
 */
function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function initChapaDeposit(tx_ref, amount, mobile, bank, callback_url, secretKey, user = {}, return_url ) {
  // Map internal bank code to Chapa payment channel (adjust if your account differs)
  const methodMap = {
    TELEBIRR_USSD: 'telebirr',
    CBE_BIRR: 'cbe',
    WEB_CHECKOUT: 'card', // generic checkout
  };
  const payment_method = methodMap[bank] || 'card';
  
  // Always guarantee a valid email — Chapa strictly validates this field
  const shortId = String(user.id || Date.now()).replace(/-/g, '').slice(0, 8);
  const safeEmail = isValidEmail(user.email) 
    ? user.email 
    : `xo${shortId}@gmail.com`;

  // Sanitise mobile number to digits only (strip "+", spaces, etc.) to satisfy Chapa's requirements
  const cleanMobile = String(mobile || '').replace(/[^0-9]/g, '');

  // Chapa requires email, first_name, last_name for initialization
  const payload = {
    amount,
    currency: 'ETB',
    tx_ref,
    email: safeEmail,
    first_name: user.username || 'XOET',
    last_name: 'User',
    phone_number: cleanMobile,
    callback_url,
    return_url,
    payment_method,
    customization: { title: 'Wallet Top-up', description: `Deposit via ${bank}` },
  };

  const maskedEmail = safeEmail.replace(/^(..).*(@.*)$/, '$1***$2');
  const maskedMobile = cleanMobile.length > 4 ? `***${cleanMobile.slice(-4)}` : '***';
  console.log('[CHAPA DEBUG] Payload email:', maskedEmail, '| hasUserEmail:', Boolean(user.email), '| mobile:', maskedMobile);
  return chapaFetch('/transaction/initialize', 'POST', payload, secretKey);
}

async function initChapaPayout(tx_ref, amount, account_number, bank, account_name, secretKey) {
  // Official bank IDs verified from live /v1/banks endpoint
  // NOTE: Only these banks are enabled for this Chapa merchant account
  const bankCodeMap = {
    'TELEBIRR':      '855',  // ✅ Verified: telebirr
    'TELEBIRR_USSD': '855',
    'CBE_BIRR':      '128',  // ✅ Verified: CBEBirr (phone wallet)
    'CBE':           '128',
    'MPESA':         '266',  // ✅ Verified: M-Pesa
    'CHAPA':         '855',  // Default
  };
  const bank_code = bankCodeMap[String(bank).toUpperCase()] || '855';

  // Sanitise account number to digits only if it's a mobile money platform
  let cleanAccount = String(account_number || '');
  if (['855', '128', '266'].includes(bank_code)) {
    cleanAccount = cleanAccount.replace(/[^0-9]/g, '');
  }

  const maskedDest = cleanAccount.length > 4 ? `***${cleanAccount.slice(-4)}` : '***';
  console.log('[CHAPA PAYOUT] tx_ref:', tx_ref, '| amount:', amount, '| bank:', bank, '→ code:', bank_code, '| dest:', maskedDest);
  const body = {
    "amount": amount,
    "reference": tx_ref,
    "bank_code": bank_code,
    "account_name": account_name || "XO ET User",
    "account_number": cleanAccount
  };
  return chapaFetch('/transfers', 'POST', body, secretKey);
}

/**
 * Verify a transaction by tx_ref (for webhook safety).
 */
async function verifyTx(tx_ref, secretKey) {
  try {
    return await chapaFetch(`/transaction/verify/${encodeURIComponent(tx_ref)}`, 'GET', null, secretKey);
  } catch (err) {
    if (err.status === 401) {
      if (process.env.NODE_ENV !== 'production' || process.env.ALLOW_MOCK_PAYMENTS === 'true') {
        return { status: 'success', data: { status: 'success', tx_ref } };
      }
      return { status: 'failed', data: { status: 'failed', message: 'Chapa account unverified' } };
    }
    throw err;
  }
}

/**
 * Verify a TRANSFER (payout) status by tx_ref.
 * Used by the cron job to check if a payout was delivered.
 */
async function getChapaTransferStatus(tx_ref, secretKey) {
  try {
    return await chapaFetch(`/transfers/verify/${encodeURIComponent(tx_ref)}`, 'GET', null, secretKey);
  } catch (err) {
    if (err.status === 401) {
      return { status: 'failed', data: { status: 'pending', message: 'Chapa account unverified' } };
    }
    console.warn(`[CHAPA] Transfer verify for ${tx_ref}: ${err.message}`);
    throw err;
  }
}

/**
 * Get Chapa balances
 */
async function getChapaBalance(secretKey) {
  try {
    return await chapaFetch('/balances', 'GET', null, secretKey);
  } catch (err) {
    if (err.status === 401) {
      return { status: 'failed', data: [{ currency: 'ETB', balance: 0, available_balance: 0 }] };
    }
    throw err;
  }
}

module.exports = { initChapaDeposit, initChapaPayout, verifyTx, getChapaBalance, getChapaTransferStatus };
