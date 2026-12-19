'use strict';

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const PARTIAL_TTL_MS = 15 * 60 * 1000;

const memoryCache = new Map();
const inFlight = new Map();

function normalizeDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Données détaillées du match invalides.');
  }

  return {
    fixture: value.fixture ?? null,
    statistics: value.statistics ?? null,
    events: value.events ?? null,
    availability: value.availability &&
      typeof value.availability === 'object' &&
      !Array.isArray(value.availability)
        ? value.availability
        : {
            fixture: value.fixture != null,
            statistics: value.statistics != null,
            events: value.events != null
          }
  };
}

function isCompleteFixtureDetails(details) {
  return (
    details?.fixture !== null &&
    details?.fixture !== undefined &&
    details?.statistics !== null &&
    details?.statistics !== undefined &&
    details?.events !== null &&
    Array.isArray(details?.events) &&
    details?.availability?.fixture === true &&
    details?.availability?.statistics === true &&
    details?.availability?.events === true
  );
}

function isFinishedFixture(details) {
  const status = String(details?.fixture?.status || '').trim().toUpperCase();
  return status === 'FT';
}

function getDetailsTtl(details, ttlMs) {
  return isCompleteFixtureDetails(details)
    ? ttlMs
    : Math.min(ttlMs, PARTIAL_TTL_MS);
}

function isFresh(fetchedAt, details, ttlMs) {
  if (isCompleteFixtureDetails(details) && isFinishedFixture(details)) {
    return true;
  }

  const age = Date.now() - fetchedAt;

  return Number.isFinite(age) &&
    age >= 0 &&
    age < getDetailsTtl(details, ttlMs);
}

function createFixtureDetailsCache({
  pool,
  fetchDetails,
  ttlMs = DEFAULT_TTL_MS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new Error('Une connexion PostgreSQL valide est obligatoire.');
  }

  if (typeof fetchDetails !== 'function') {
    throw new Error('La fonction fetchDetails est obligatoire.');
  }

  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('La durée du cache doit être positive.');
  }

  async function initialize() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sportapi_fixture_details_cache (
        fixture_id TEXT PRIMARY KEY,
        statistics JSONB,
        events JSONB,
        availability JSONB NOT NULL DEFAULT '{}'::jsonb,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await pool.query(`
      ALTER TABLE sportapi_fixture_details_cache
      ADD COLUMN IF NOT EXISTS fixture JSONB
    `);

    console.log('BATBOT : cache PostgreSQL des détails SportAPI prêt.');
  }

  async function getFixtureDetails(fixtureId, apiKey) {
    const id = String(fixtureId ?? '').trim();

    if (!id) {
      throw new Error('Identifiant SportAPI du match manquant.');
    }

    const cached = memoryCache.get(id);

    if (cached && isFresh(cached.fetchedAt, cached.details, ttlMs)) {
      return cached.details;
    }

    if (inFlight.has(id)) {
      return inFlight.get(id);
    }

    const operation = loadFixtureDetails(id, apiKey);
    inFlight.set(id, operation);

    try {
      return await operation;
    } finally {
      if (inFlight.get(id) === operation) {
        inFlight.delete(id);
      }
    }
  }

  async function getFreshCachedFixtureDetails(fixtureId) {
    const id = String(fixtureId ?? '').trim();

    if (!id) return null;

    const cached = memoryCache.get(id);

    if (cached && isFresh(cached.fetchedAt, cached.details, ttlMs)) {
      return cached.details;
    }

    const result = await pool.query(
      `SELECT fixture, statistics, events, availability, fetched_at
       FROM sportapi_fixture_details_cache
       WHERE fixture_id = $1`,
      [id]
    );

    const row = result.rows[0] || null;

    if (!row) return null;

    const fetchedAt = new Date(row.fetched_at).getTime();

    const details = normalizeDetails({
      fixture: row.fixture,
      statistics: row.statistics,
      events: row.events,
      availability: row.availability
    });

    if (!isFresh(fetchedAt, details, ttlMs)) {
      return null;
    }

    memoryCache.set(id, { details, fetchedAt });

    return details;
  }

  async function loadFixtureDetails(id, apiKey) {
    const client = await pool.connect();
    const lockKey = `batbot:sportapi:fixture-details:${id}`;

    let lockAcquired = false;
    let staleDetails = null;

    try {
      await client.query(
        'SELECT pg_advisory_lock(hashtextextended($1, 0))',
        [lockKey]
      );

      lockAcquired = true;

      const result = await client.query(
        `SELECT fixture, statistics, events, availability, fetched_at
         FROM sportapi_fixture_details_cache
         WHERE fixture_id = $1`,
        [id]
      );

      const row = result.rows[0] || null;

      if (row) {
        staleDetails = normalizeDetails({
          fixture: row.fixture,
          statistics: row.statistics,
          events: row.events,
          availability: row.availability
        });

        const fetchedAt = new Date(row.fetched_at).getTime();

        if (isFresh(fetchedAt, staleDetails, ttlMs)) {
          memoryCache.set(id, {
            details: staleDetails,
            fetchedAt
          });

          return staleDetails;
        }
      }

      try {
        const details = normalizeDetails(
          await fetchDetails(id, apiKey)
        );

        await client.query(
          `INSERT INTO sportapi_fixture_details_cache
             (fixture_id, fixture, statistics, events, availability, fetched_at)
           VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, NOW())
           ON CONFLICT (fixture_id)
           DO UPDATE SET
             fixture = EXCLUDED.fixture,
             statistics = EXCLUDED.statistics,
             events = EXCLUDED.events,
             availability = EXCLUDED.availability,
             fetched_at = NOW()`,
          [
            id,
            JSON.stringify(details.fixture),
            JSON.stringify(details.statistics),
            JSON.stringify(details.events),
            JSON.stringify(details.availability)
          ]
        );

        memoryCache.set(id, {
          details,
          fetchedAt: Date.now()
        });

        return details;
      } catch (error) {
        if (staleDetails) {
          console.warn(
            `BATBOT : anciennes données conservées pour le match ${id} :`,
            error.message
          );

          memoryCache.set(id, {
            details: staleDetails,
            fetchedAt: 0
          });

          return staleDetails;
        }

        throw error;
      }
    } finally {
      try {
        if (lockAcquired) {
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [lockKey]
          );
        }
      } finally {
        client.release();
      }
    }
  }

  function clearMemoryCache() {
    memoryCache.clear();
  }

  return {
    initialize,
    getFixtureDetails,
    getFreshCachedFixtureDetails,
    clearMemoryCache
  };
}

module.exports = {
  createFixtureDetailsCache,
  DEFAULT_TTL_MS,
  PARTIAL_TTL_MS
};
