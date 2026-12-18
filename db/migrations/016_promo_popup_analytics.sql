-- Migration 016: Per-promotion popup reach & engagement analytics
-- NOTE: File-only migration; never apply migrations automatically.

CREATE TABLE IF NOT EXISTS public.promo_popup_events (
  id BIGSERIAL PRIMARY KEY,
  popup_id UUID NOT NULL REFERENCES public.promo_popups(id) ON DELETE CASCADE,
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  viewer_key TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('view', 'complete', 'dismiss')),
  watch_seconds INTEGER NOT NULL DEFAULT 0 CHECK (watch_seconds >= 0 AND watch_seconds <= 300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_promo_popup_events_popup_id
  ON public.promo_popup_events (popup_id);

CREATE INDEX IF NOT EXISTS idx_promo_popup_events_popup_viewer
  ON public.promo_popup_events (popup_id, viewer_key, event_type);
