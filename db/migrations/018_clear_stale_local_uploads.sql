-- 018_clear_stale_local_uploads.sql
-- Removes legacy local-disk /uploads/... avatar references that return 404 HTML
-- after Railway container redeploys. Clients automatically render the SVG
-- fallback avatar when users.avatar IS NULL.
--
-- Review first with:
--   SELECT id, username, avatar FROM public.users WHERE avatar LIKE '/uploads/%';
--
-- Then run manually in Supabase SQL Editor (do NOT run automatically from app):

UPDATE public.users
SET avatar = NULL,
    updated_at = NOW()
WHERE avatar LIKE '/uploads/%';
