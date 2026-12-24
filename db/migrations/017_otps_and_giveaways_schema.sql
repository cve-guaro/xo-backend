-- 017_otps_and_giveaways_schema.sql
-- Idempotent schema sync for older databases created from supabase_init.sql
-- Fixes:
--   1. SMS OTP 500: missing otps.code / used / tried columns (legacy table used otp)
--   2. Cron Task 3 error: missing giveaways.status (and related) columns

-- 1) OTPS table
CREATE TABLE IF NOT EXISTS public.otps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number TEXT NOT NULL,
  code TEXT,
  used BOOLEAN DEFAULT false,
  tried INTEGER DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.otps ADD COLUMN IF NOT EXISTS code TEXT;
ALTER TABLE public.otps ADD COLUMN IF NOT EXISTS used BOOLEAN DEFAULT false;
ALTER TABLE public.otps ADD COLUMN IF NOT EXISTS tried INTEGER DEFAULT 0;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'otps'
      AND column_name = 'otp'
  ) THEN
    EXECUTE 'UPDATE public.otps SET code = otp WHERE code IS NULL';
    EXECUTE 'ALTER TABLE public.otps ALTER COLUMN otp DROP NOT NULL';
  END IF;
END $$;

UPDATE public.otps SET used = false WHERE used IS NULL;
UPDATE public.otps SET tried = 0 WHERE tried IS NULL;

CREATE INDEX IF NOT EXISTS idx_otps_number ON public.otps(number);

-- 2) GIVEAWAYS table
ALTER TABLE public.giveaways ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'PROMOCODE';
ALTER TABLE public.giveaways ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'ACTIVE';
ALTER TABLE public.giveaways ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE public.giveaways ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
ALTER TABLE public.giveaways ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ;

UPDATE public.giveaways SET status = 'ACTIVE' WHERE status IS NULL;
UPDATE public.giveaways SET type = 'PROMOCODE' WHERE type IS NULL;
