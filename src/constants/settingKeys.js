/**
 * Canonical global_settings keys used across Backend (xoet_backend) and Admin UI (xoet-3).
 * Must stay in sync with xoet-3/constants/settingKeys.ts.
 */
const SETTING_KEYS = Object.freeze({
  // XO Battle controls
  XO_LOCK_ALL: 'xo_lock_all',
  XO_LOCK_ROOMS: 'xo_lock_rooms',
  XO_LOCK_FRIENDS: 'xo_lock_friends',
  ROOMS_LOCKED: 'rooms_locked',
  XO_BOT_FALLBACK: 'bot_fallback',
  XO_FILL_SECONDS: 'fill_seconds',

  // Spin controls (canonical names matching spinRoom.js & admin/spin.tsx)
  SPIN_GAME_ENABLED: 'spin_game_enabled',
  SPIN_LOCK_ALL: 'spin_lock_all',
  SPIN_LOCK_RAIL: 'spin_lock_rail',
  SPIN_LOCK_5P: 'spin_lock_5p',
  SPIN_5P_ENTRY_AMOUNT: 'spin_5p_entry_amount',
  SPIN_5P_BOTS_ENABLED: 'spin_5p_bots_enabled',
  SPIN_RAIL_BOTS_ENABLED: 'spin_rail_bots_enabled',
  SPIN_RAIL_TIMER: 'spin_rail_timer',

  // RPS controls
  RPS_PAUSED: 'rps_paused',
  RPS_BOTS_ENABLED: 'rps_bots_enabled',

  // Maintenance & security lockdown controls
  MAINTENANCE_MODE: 'maintenance_mode',
  SYSTEM_EMERGENCY_LOCKOUT: 'system_emergency_lockout',
  MOBILE_APP_LOCKOUT: 'mobile_app_lockout',
  LOCKDOWN_WHITELIST: 'lockdown_whitelist',

  // Feature flags
  FEATURE_DEPOSITS: 'feature_deposits',
  FEATURE_WITHDRAWALS: 'feature_withdrawals',
  FEATURE_MATCHMAKING: 'feature_matchmaking',
  FEATURE_FRIEND_MATCH: 'feature_friend_match',
  FEATURE_LEADERBOARD: 'feature_leaderboard',

  // Leaderboard & promotions
  LEADERBOARD_ENABLED: 'leaderboard_enabled',
  LEADERBOARD_AUTO_APPROVE: 'leaderboard_auto_approve',
  LEADERBOARD_SMS_TEMPLATE: 'leaderboard_sms_template',
  FAKE_TICKER_ENABLED: 'fake_ticker_enabled',

  // Wallet, payouts & giveaways
  WELCOME_BONUS_ACTIVE: 'welcome_bonus_active',
  WELCOME_BONUS_AMOUNT: 'welcome_bonus_amount',
  CURRENT_GIVEAWAY_VERSION: 'current_giveaway_version',
  MIN_WITHDRAW_AMOUNT: 'min_withdraw_amount',
  MIN_DEPOSIT_AMOUNT: 'min_deposit_amount',
  IS_MANUAL_APPROVAL_ENABLED: 'is_manual_approval_enabled',
  AUTO_PAYOUT_THRESHOLD: 'auto_payout_threshold',
  MAX_DAILY_WITHDRAW_AMOUNT: 'max_daily_withdraw_amount',
  MAX_DAILY_WITHDRAW_COUNT: 'max_daily_withdraw_count',
  SHOW_ONLINE_COUNT: 'show_online_count',
  REFERRAL_ENABLED: 'referral_enabled',
  REFERRAL_BONUS_AMOUNT: 'referral_bonus_amount',
});

module.exports = { SETTING_KEYS };
