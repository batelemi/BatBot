-- BATBOT PRO : cache indépendant des détails des matchs SportAPI
-- Création idempotente : aucune suppression de table ou de données.

CREATE TABLE IF NOT EXISTS sportapi_fixture_details_cache (
    fixture_id TEXT PRIMARY KEY,
    statistics JSONB,
    events JSONB,
    availability JSONB NOT NULL DEFAULT '{}'::jsonb,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE sportapi_fixture_details_cache
ADD COLUMN IF NOT EXISTS fixture JSONB;
