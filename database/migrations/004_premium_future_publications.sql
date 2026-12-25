BEGIN;

-- Accès Premium gratuit limité à la date d'inscription.
-- Les anciens utilisateurs restent inchangés.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS premium_free_access_date DATE;

-- Date de la première publication Premium attribuée au nouvel utilisateur.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS premium_free_access_publication_date DATE;

-- Empêche de mettre plusieurs fois en file la notification d'expiration.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS premium_free_access_expired_enqueued_at TIMESTAMPTZ;

-- Une ligne indépendante par date de publication Premium.
CREATE TABLE IF NOT EXISTS batbot_premium_daily_publications (
  publication_date DATE PRIMARY KEY,

  prepared_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
  published_picks JSONB NOT NULL DEFAULT '[]'::jsonb,

  preparation_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (
      preparation_status IN ('pending', 'empty', 'ready', 'published')
    ),

  prepared_at TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  next_retry_at TIMESTAMPTZ,

  preparation_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (preparation_attempts >= 0),

  published_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_batbot_premium_publications_retry
  ON batbot_premium_daily_publications (
    preparation_status,
    next_retry_at
  );

-- Préserver d'abord la publication historique.
-- ON CONFLICT DO NOTHING empêche d'écraser une date déjà migrée.
INSERT INTO batbot_premium_daily_publications (
  publication_date,
  prepared_picks,
  published_picks,
  preparation_status,
  prepared_at,
  last_attempt_at,
  preparation_attempts,
  published_at,
  updated_at
)
SELECT
  published_for,
  '[]'::jsonb,
  COALESCE(published_picks, '[]'::jsonb),
  'published',
  updated_at,
  updated_at,
  0,
  updated_at,
  COALESCE(updated_at, NOW())
FROM batbot_premium_daily_state
WHERE state_key = 'batbot_premium_daily_publications_v1'
  AND published_for IS NOT NULL
ON CONFLICT (publication_date) DO NOTHING;

-- Préserver également la dernière préparation, même si elle est vide.
INSERT INTO batbot_premium_daily_publications (
  publication_date,
  prepared_picks,
  published_picks,
  preparation_status,
  prepared_at,
  last_attempt_at,
  next_retry_at,
  preparation_attempts,
  updated_at
)
SELECT
  prepared_for,
  COALESCE(prepared_picks, '[]'::jsonb),
  '[]'::jsonb,
  CASE
    WHEN jsonb_array_length(COALESCE(prepared_picks, '[]'::jsonb)) > 0
      THEN 'ready'
    ELSE 'empty'
  END,
  updated_at,
  updated_at,
  CASE
    WHEN jsonb_array_length(COALESCE(prepared_picks, '[]'::jsonb)) = 0
      THEN COALESCE(updated_at, NOW()) + INTERVAL '30 minutes'
    ELSE NULL
  END,
  1,
  COALESCE(updated_at, NOW())
FROM batbot_premium_daily_state
WHERE state_key = 'batbot_premium_daily_publications_v1'
  AND prepared_for IS NOT NULL
ON CONFLICT (publication_date) DO NOTHING;

COMMIT;
