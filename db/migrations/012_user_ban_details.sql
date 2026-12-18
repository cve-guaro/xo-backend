-- Migration 012: Structured Temporary / Permanent User Ban Metadata
-- NOTE: File-only migration; apply manually when deploying schema updates.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS banned BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ban_type TEXT,
  ADD COLUMN IF NOT EXISTS banned_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ban_reason TEXT,
  ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'users_ban_type_check'
      AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_ban_type_check
      CHECK (ban_type IN ('temporary', 'permanent'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_banned_until
  ON public.users (banned, banned_until)
  WHERE banned = true;
