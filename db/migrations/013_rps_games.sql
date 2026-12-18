-- Migration 013: Rock Paper Scissors (rps_games) schema & hot-path indexes
-- NOTE: File-only migration; apply manually when deploying schema updates.
-- Matches every column read/written by src/games/rps/rpsSocketHandler.js and src/routes/rps.js.

CREATE TABLE IF NOT EXISTS public.rps_games (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id TEXT NOT NULL,

  -- Players
  player_1 UUID NOT NULL REFERENCES public.users(id),
  player_2 UUID REFERENCES public.users(id),

  -- Financial amounts (integers in ETB)
  stake_amount INTEGER NOT NULL CHECK (stake_amount >= 10),
  pot_amount INTEGER NOT NULL DEFAULT 0,
  fee_amount INTEGER NOT NULL DEFAULT 0,
  fee_percent INTEGER NOT NULL DEFAULT 20,
  prize_amount INTEGER NOT NULL DEFAULT 0,

  -- Outcome & match state
  winner_id UUID REFERENCES public.users(id),
  score_p1 INTEGER NOT NULL DEFAULT 0,
  score_p2 INTEGER NOT NULL DEFAULT 0,
  rounds_data JSONB NOT NULL DEFAULT '[]'::jsonb,
  best_of INTEGER NOT NULL DEFAULT 3 CHECK (best_of IN (3, 5)),
  wins_needed INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'waiting',

  -- Stake bucket breakdown for AML 1x rollover-safe refunds & payouts
  bonus_used_p1 INTEGER NOT NULL DEFAULT 0,
  bonus_used_p2 INTEGER NOT NULL DEFAULT 0,
  withdrawable_used_p1 INTEGER NOT NULL DEFAULT 0,
  withdrawable_used_p2 INTEGER NOT NULL DEFAULT 0,
  locked_used_p1 INTEGER NOT NULL DEFAULT 0,
  locked_used_p2 INTEGER NOT NULL DEFAULT 0,

  -- Payout idempotency key (one payout per match)
  payout_idempotency_key TEXT,

  -- Timestamps
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ensure columns exist if rps_games was seeded earlier with a minimal schema
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS fee_percent INTEGER NOT NULL DEFAULT 20;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS wins_needed INTEGER NOT NULL DEFAULT 2;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS prize_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS bonus_used_p1 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS bonus_used_p2 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS withdrawable_used_p1 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS withdrawable_used_p2 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS locked_used_p1 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS locked_used_p2 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS payout_idempotency_key TEXT;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE public.rps_games ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'rps_games_status_check'
      AND conrelid = 'public.rps_games'::regclass
  ) THEN
    ALTER TABLE public.rps_games
      ADD CONSTRAINT rps_games_status_check
      CHECK (status IN ('pending', 'waiting', 'active', 'completed', 'finished', 'paid', 'cancelled', 'refunded', 'payout_failed'));
  END IF;
END $$;

-- Unique guards
CREATE UNIQUE INDEX IF NOT EXISTS uq_rps_games_room_id
  ON public.rps_games (room_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rps_games_payout_idem
  ON public.rps_games (payout_idempotency_key)
  WHERE payout_idempotency_key IS NOT NULL;

-- Indexes on user IDs, created_at, and status
CREATE INDEX IF NOT EXISTS idx_rps_games_player_1
  ON public.rps_games (player_1);

CREATE INDEX IF NOT EXISTS idx_rps_games_player_2
  ON public.rps_games (player_2);

CREATE INDEX IF NOT EXISTS idx_rps_games_winner_id
  ON public.rps_games (winner_id);

CREATE INDEX IF NOT EXISTS idx_rps_games_created_at
  ON public.rps_games (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rps_games_status
  ON public.rps_games (status);
