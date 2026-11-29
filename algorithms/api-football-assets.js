'use strict';

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_DAILY_LIMIT = 70;
const memoryCache = new Map();
const inFlight = new Map();

function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function createApiFootballAssets({
  pool,
  apiKey = process.env.API_FOOTBALL_KEY || process.env.APIFOOTBALL_KEY,
  fetchImpl = globalThis.fetch,
  ttlMs = DEFAULT_TTL_MS
} = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('Une connexion PostgreSQL valide est obligatoire.');
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('La fonction fetch est obligatoire.');
  }

  async function initialize() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_football_visual_assets (
        asset_key TEXT PRIMARY KEY,
        asset_url TEXT NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_football_visual_quota (
        usage_date DATE PRIMARY KEY DEFAULT CURRENT_DATE,
        request_count INTEGER NOT NULL DEFAULT 0
          CHECK (request_count >= 0),
        paused_until TIMESTAMPTZ
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_football_visual_quota_state (
        id SMALLINT PRIMARY KEY CHECK (id = 1),
        paused_until TIMESTAMPTZ
      )
    `);
    await pool.query(`
      INSERT INTO api_football_visual_quota_state (id, paused_until)
      VALUES (1, NULL)
      ON CONFLICT (id) DO NOTHING
    `);
    console.log('BATBOT : cache et quota PostgreSQL API-Football prêts.');
  }

  function buildKey(kind, name, country) {
    const normalizedKind = String(kind || '').trim().toLowerCase();
    const normalizedName = normalizeName(name);
    const normalizedCountry = normalizeName(country);

    if (!['team', 'league'].includes(normalizedKind) || !normalizedName) {
      return null;
    }

    return `${normalizedKind}:${normalizedCountry}:${normalizedName}`;
  }

  function isAllowedImageUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' &&
        url.hostname === 'media.api-sports.io' &&
        !url.username &&
        !url.password;
    } catch (_) {
      return false;
    }
  }

  async function readCached(key) {
    const memory = memoryCache.get(key);
    if (memory) {
      const cacheTtl = memory.url === false
        ? NEGATIVE_TTL_MS
        : ttlMs;

      if (Date.now() - memory.fetchedAt < cacheTtl) {
        return memory.url;
      }
    }

    const result = await pool.query(
      `SELECT asset_url, fetched_at
       FROM api_football_visual_assets
       WHERE asset_key = $1`,
      [key]
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    const fetchedAt = new Date(row.fetched_at).getTime();
    const age = Date.now() - fetchedAt;
    const cacheTtl = row.asset_url === ''
      ? NEGATIVE_TTL_MS
      : ttlMs;

    if (!Number.isFinite(age) || age < 0 || age >= cacheTtl) {
      return null;
    }

    if (row.asset_url === '') {
      memoryCache.set(key, { url: false, fetchedAt });
      return false;
    }

    if (!isAllowedImageUrl(row.asset_url)) {
      return null;
    }

    memoryCache.set(key, { url: row.asset_url, fetchedAt });
    return row.asset_url;
  }

  async function reserveDailyCall() {
    const configuredLimit = Number.parseInt(
      process.env.API_FOOTBALL_VISUAL_DAILY_LIMIT || '',
      10
    );
    const dailyLimit = Number.isInteger(configuredLimit) && configuredLimit > 0
      ? configuredLimit
      : DEFAULT_DAILY_LIMIT;

    const result = await pool.query(
      `INSERT INTO api_football_visual_quota (usage_date, request_count)
       SELECT CURRENT_DATE, 1
       WHERE NOT EXISTS (
         SELECT 1
         FROM api_football_visual_quota_state
         WHERE id = 1 AND paused_until > NOW()
       )
       ON CONFLICT (usage_date) DO UPDATE SET
         request_count = api_football_visual_quota.request_count + 1
       WHERE api_football_visual_quota.request_count < $1
         AND (
           api_football_visual_quota.paused_until IS NULL
           OR api_football_visual_quota.paused_until <= NOW()
         )
         AND NOT EXISTS (
           SELECT 1
           FROM api_football_visual_quota_state
           WHERE id = 1 AND paused_until > NOW()
         )
       RETURNING request_count`,
      [dailyLimit]
    );

    return result.rows.length > 0;
  }

  async function pauseAfterRateLimit() {
    await pool.query(
      `INSERT INTO api_football_visual_quota_state (id, paused_until)
       VALUES (1, NOW() + INTERVAL '24 hours')
       ON CONFLICT (id) DO UPDATE SET
         paused_until = EXCLUDED.paused_until`
    );
  }

  async function searchAsset(kind, name, country) {
    if (!apiKey) {
      throw new Error('La clé API-Football n’est pas configurée sur le serveur.');
    }

    const endpoint = kind === 'team' ? 'teams' : 'leagues';
    const params = new URLSearchParams({ search: String(name).trim() });

    if (String(country || '').trim()) {
      params.set('country', String(country).trim());
    }

    const reserved = await reserveDailyCall();
    if (!reserved) {
      const error = new Error('Quota quotidien API-Football visuel atteint ou suspendu.');
      error.code = 'API_FOOTBALL_VISUAL_QUOTA';
      throw error;
    }

    const response = await fetchImpl(
      `https://v3.football.api-sports.io/${endpoint}?${params.toString()}`,
      {
        method: 'GET',
        headers: { 'x-apisports-key': apiKey },
        signal: AbortSignal.timeout(12000)
      }
    );

    if (response.status === 429) {
      await pauseAfterRateLimit();
      const error = new Error('API-Football a répondu HTTP 429.');
      error.code = 'API_FOOTBALL_RATE_LIMIT';
      throw error;
    }

    if (!response.ok) {
      throw new Error(`API-Football a répondu HTTP ${response.status}.`);
    }

    const data = await response.json();

    if (data && data.errors && Object.keys(data.errors).length > 0) {
      throw new Error('API-Football a retourné une erreur API.');
    }

    const results = Array.isArray(data.response) ? data.response : [];
    const wantedName = normalizeName(name);

    for (const item of results) {
      const entity = kind === 'team' ? item.team : item.league;
      const candidateName = normalizeName(entity && entity.name);
      const imageUrl = entity && entity.logo;

      if (candidateName === wantedName && isAllowedImageUrl(imageUrl)) {
        return imageUrl;
      }
    }

    return null;
  }

  async function getAsset(kind, name, country = '') {
    const key = buildKey(kind, name, country);
    if (!key) {
      return null;
    }

    const cached = await readCached(key);
    if (cached === false) {
      return null;
    }
    if (cached !== null) {
      return cached;
    }

    if (inFlight.has(key)) {
      return inFlight.get(key);
    }

    const operation = (async () => {
      const url = await searchAsset(kind, name, country);
      const now = new Date();

      if (!url) {
        await pool.query(
          `INSERT INTO api_football_visual_assets
             (asset_key, asset_url, fetched_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (asset_key) DO UPDATE SET
             asset_url = EXCLUDED.asset_url,
             fetched_at = EXCLUDED.fetched_at`,
          [key, '', now]
        );
        memoryCache.set(key, { url: false, fetchedAt: now.getTime() });
        return null;
      }
      await pool.query(
        `INSERT INTO api_football_visual_assets
           (asset_key, asset_url, fetched_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (asset_key) DO UPDATE SET
           asset_url = EXCLUDED.asset_url,
           fetched_at = EXCLUDED.fetched_at`,
        [key, url, now]
      );

      memoryCache.set(key, { url, fetchedAt: now.getTime() });
      return url;
    })();

    inFlight.set(key, operation);

    try {
      return await operation;
    } finally {
      if (inFlight.get(key) === operation) {
        inFlight.delete(key);
      }
    }
  }

  function clearMemoryCache() {
    memoryCache.clear();
  }

  return {
    initialize,
    getAsset,
    clearMemoryCache
  };
}

module.exports = {
  createApiFootballAssets,
  DEFAULT_TTL_MS
};
