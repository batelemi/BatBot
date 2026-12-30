'use strict';

const DEFAULT_TTL_MS = 30 * 1000;
const memoryCache = new Map();
const inFlight = new Map();

function normalizeDate(value) {
  const date = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('Date invalide : format AAAA-MM-JJ attendu.');
  }

  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('Date de calendrier invalide.');
  }

  return date;
}

function isFresh(fetchedAt, ttlMs) {
  const age = Date.now() - fetchedAt;
  return Number.isFinite(age) && age >= 0 && age < ttlMs;
}

function normalizeFixturesPayload(value, date) {
  const fixtures = Array.isArray(value) ? value :
    value && Array.isArray(value.games) ? value.games :
    value && Array.isArray(value.fixtures) ? value.fixtures : null;

  if (!fixtures) {
    throw new Error('Réponse calendrier Basketball invalide : liste de matchs absente.');
  }

  return {
    source: 'SportAPI.ai',
    sport: 'basketball',
    date,
    count: fixtures.length,
    rejected: Number.isInteger(value?.rejected) && value.rejected >= 0 ? value.rejected : 0,
    games: fixtures,
    fixtures
  };
}

function createBasketballFixturesCache({ pool, fetchFixtures, ttlMs = DEFAULT_TTL_MS }) {
  if (pool && typeof pool.connect !== 'function') {
    throw new Error('La connexion PostgreSQL Basketball est invalide.');
  }
  if (typeof fetchFixtures !== 'function') {
    throw new Error('La fonction fetchFixtures Basketball est obligatoire.');
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('La durée du cache Basketball doit être positive.');
  }

  let databaseAvailable = Boolean(pool);
  let databaseWarningShown = false;

  function warnDatabase(error, context) {
    databaseAvailable = false;
    if (!databaseWarningShown) {
      console.warn(
        `BATBOT : cache PostgreSQL Basketball indisponible (${context}). Fonctionnement mémoire activé :`,
        error?.message || error
      );
      databaseWarningShown = true;
    }
  }

  async function initialize() {
    if (!pool) {
      databaseAvailable = false;
      console.warn('BATBOT : cache Basketball en mémoire uniquement (PostgreSQL non configuré).');
      return false;
    }

    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS sportapi_basketball_fixtures_cache (
          fixture_date DATE PRIMARY KEY,
          fixtures JSONB NOT NULL,
          fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sportapi_basketball_fixtures_fetched_at
        ON sportapi_basketball_fixtures_cache (fetched_at DESC)
      `);

      databaseAvailable = true;
      databaseWarningShown = false;
      console.log('BATBOT : cache PostgreSQL des calendriers Basketball prêt.');
      return true;
    } catch (error) {
      warnDatabase(error, 'initialisation');
      return false;
    }
  }

  async function fetchIntoMemory(date, options, stalePayload = null) {
    try {
      const payload = normalizeFixturesPayload(await fetchFixtures(date, options), date);
      memoryCache.set(date, { payload, fetchedAt: Date.now() });
      return { ...payload, cached: false };
    } catch (error) {
      if (stalePayload) {
        console.warn(
          `BATBOT : ancien calendrier Basketball conservé pour ${date} :`,
          error.message
        );
        memoryCache.set(date, { payload: stalePayload, fetchedAt: 0 });
        return { ...stalePayload, cached: true, stale: true };
      }
      throw error;
    }
  }

  async function getFreshCachedFixtures(dateValue) {
    const date = normalizeDate(dateValue);
    const cached = memoryCache.get(date);

    if (cached && isFresh(cached.fetchedAt, ttlMs)) {
      return { ...cached.payload, cached: true };
    }

    if (!pool || !databaseAvailable) return null;

    try {
      const result = await pool.query(
        `SELECT fixtures, fetched_at
         FROM sportapi_basketball_fixtures_cache
         WHERE fixture_date = $1::date`,
        [date]
      );

      const row = result.rows[0] || null;
      if (!row || !Array.isArray(row.fixtures)) return null;

      const fetchedAt = new Date(row.fetched_at).getTime();
      if (!isFresh(fetchedAt, ttlMs)) return null;

      const payload = normalizeFixturesPayload(row.fixtures, date);
      memoryCache.set(date, { payload, fetchedAt });
      return { ...payload, cached: true };
    } catch (error) {
      warnDatabase(error, 'lecture du cache');
      return null;
    }
  }

  async function loadFixtures(date, options) {
    if (!pool || !databaseAvailable) {
      return fetchIntoMemory(date, options);
    }

    let client;

    try {
      client = await pool.connect();
    } catch (error) {
      warnDatabase(error, 'connexion');
      return fetchIntoMemory(date, options);
    }

    const lockKey = `batbot:sportapi:basketball:fixtures:${date}`;
    let lockAcquired = false;
    let stalePayload = null;

    try {
      try {
        await client.query(
          'SELECT pg_advisory_lock(hashtextextended($1, 0))',
          [lockKey]
        );
        lockAcquired = true;

        const result = await client.query(
          `SELECT fixtures, fetched_at
           FROM sportapi_basketball_fixtures_cache
           WHERE fixture_date = $1::date`,
          [date]
        );

        const row = result.rows[0] || null;

        if (row && Array.isArray(row.fixtures)) {
          stalePayload = normalizeFixturesPayload(row.fixtures, date);
          const fetchedAt = new Date(row.fetched_at).getTime();

          if (isFresh(fetchedAt, ttlMs)) {
            memoryCache.set(date, { payload: stalePayload, fetchedAt });
            return { ...stalePayload, cached: true };
          }
        }
      } catch (error) {
        warnDatabase(error, 'lecture ou verrouillage');
        return await fetchIntoMemory(date, options, stalePayload);
      }

      try {
        const payload = normalizeFixturesPayload(
          await fetchFixtures(date, options),
          date
        );

        try {
          await client.query(
            `INSERT INTO sportapi_basketball_fixtures_cache
               (fixture_date, fixtures, fetched_at)
             VALUES ($1::date, $2::jsonb, NOW())
             ON CONFLICT (fixture_date)
             DO UPDATE SET fixtures = EXCLUDED.fixtures, fetched_at = NOW()`,
            [date, JSON.stringify(payload.fixtures)]
          );
        } catch (error) {
          warnDatabase(error, 'enregistrement');
        }

        memoryCache.set(date, { payload, fetchedAt: Date.now() });
        return { ...payload, cached: false };
      } catch (error) {
        if (!stalePayload) throw error;

        console.warn(
          `BATBOT : ancien calendrier Basketball conservé pour ${date} :`,
          error.message
        );
        memoryCache.set(date, { payload: stalePayload, fetchedAt: 0 });
        return { ...stalePayload, cached: true, stale: true };
      }
    } finally {
      try {
        if (lockAcquired) {
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [lockKey]
          );
        }
      } catch (error) {
        warnDatabase(error, 'libération du verrou');
      } finally {
        client.release();
      }
    }
  }

  async function getFixtures(dateValue, options = {}) {
    const date = normalizeDate(dateValue);
    const cached = memoryCache.get(date);

    if (cached && isFresh(cached.fetchedAt, ttlMs)) {
      return { ...cached.payload, cached: true };
    }

    if (inFlight.has(date)) return inFlight.get(date);

    const operation = loadFixtures(date, options);
    inFlight.set(date, operation);

    try {
      return await operation;
    } finally {
      if (inFlight.get(date) === operation) {
        inFlight.delete(date);
      }
    }
  }

  function clearMemoryCache() {
    memoryCache.clear();
  }

  return {
    initialize,
    getFixtures,
    getFreshCachedFixtures,
    clearMemoryCache
  };
}

module.exports = {
  createBasketballFixturesCache,
  DEFAULT_TTL_MS,
  normalizeDate
};
