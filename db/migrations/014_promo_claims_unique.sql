-- Migration 014: Ensure unique (promo_id, user_id) and (giveaway_id, user_id)
-- constraints exist on promo claim tables (idempotent, safe to re-run).

CREATE TABLE IF NOT EXISTS promocode_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promo_id UUID NOT NULL,
  user_id UUID NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_promocode_claim
  ON promocode_claims (promo_id, user_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_giveaway_claim
  ON giveaway_claims (giveaway_id, user_id);
