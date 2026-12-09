-- Migration 012: Structured Temporary / Permanent User Ban Metadata
-- NOTE: File-only migration; apply manually when deploying schema updates.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS ban_type TEXT CHECK (ban_type IN ('temporary', 'permanent')),
  ADD COLUMN IF NOT EXISTS banned_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ban_reason TEXT,
  ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_banned_until ON users (banned, banned_until) WHERE banned = true;
