'use strict';

const API_BASE = 'https://sportapi.ai/api';
const REQUEST_TIMEOUT_MS = 15000;

const { reserveSportApiCall } = require('../sportapi-quota');
const { createBasketballFixturesCache } = require('./sportapi-basketball-fixtures-cache');
const { analyzeBasketballMatch } = require('./basketball-prediction-engine');

function normalizeGame(game) {
  if (!game || typeof game !== 'object' || Array.isArray(game)) {
    return null;
  }

  const id = game.id;
  const home = game.home;
  const away = game.away;
  const league = game.league || {};
  const start = String(game.start || '').trim();
  const status = String(game.status || '').trim().toUpperCase();
  const validId =
    (typeof id === 'string' && id.trim().length > 0) ||
    (typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
  const validStart = (() => {
    const match = start.match(
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-](\d{2}):(\d{2}))$/i
    );

    if (!match) return false;

    const [, year, month, day, hour, minute, second, , zone, offsetHour, offsetMinute] = match;

    const y = Number(year);
    const m = Number(month);
    const d = Number(day);
    const h = Number(hour);
    const min = Number(minute);
    const sec = Number(second);

    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

    if (
      m < 1 || m > 12 ||
      d < 1 || d > daysInMonth ||
      h > 23 || min > 59 || sec > 59
    ) return false;

    if (zone.toUpperCase() !== 'Z') {
      if (Number(offsetHour) > 23 || Number(offsetMinute) > 59) return false;
    }

    return Number.isFinite(Date.parse(start));
  })();

  if (
    !validId ||
    !home || typeof home !== 'object' ||
    !away || typeof away !== 'object' ||
    !String(home.name || '').trim() ||
    !String(away.name || '').trim() ||
    !validStart ||
    !status
  ) {
    return null;
  }

  const validScore = value =>
    value !== null &&
    value !== undefined &&
    value !== '' &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0;

  const finished = ['FT', 'AOT'].includes(status);
  const cancelled = ['CANC'].includes(status);
  const postponed = ['POST'].includes(status);
  const live = /^Q[1-4]$/.test(status) ||
    /^H[1-2]$/.test(status) ||
    ['HT', 'OT'].includes(status);

  return {
    id: String(id),
    start,
    status,
    live: !finished && !cancelled && !postponed && live,
    period: game.period ?? null,
    clock: game.clock ?? null,
    league: {
      id: league.id == null ? null : String(league.id),
      name: String(league.name || 'Compétition inconnue'),
      slug: league.slug || null
    },
    home: {
      id: home.id == null ? null : String(home.id),
      name: String(home.name).trim(),
      abbreviation: home.abbreviation || null,
      logo: home.logo_url || null,
      score: validScore(home.score) ? Number(home.score) : null,
      periods: Array.isArray(home.periods) ? home.periods : []
    },
    away: {
      id: away.id == null ? null : String(away.id),
      name: String(away.name).trim(),
      abbreviation: away.abbreviation || null,
      logo: away.logo_url || null,
      score: validScore(away.score) ? Number(away.score) : null,
      periods: Array.isArray(away.periods) ? away.periods : []
    },
    season: game.season || null,
    stage: game.stage || null,
    venue: game.venue || null,
    hasBoxscore: game.has_boxscore === true,
    eligibility: {
      finished,
      cancelled,
      postponed,
      live,
      scheduled: status === 'NS'
    }
  };
}


function createBasketballService({
  fetchImpl = globalThis.fetch,
  reserveCall = reserveSportApiCall,
  apiBase = API_BASE,
  timeoutMs = REQUEST_TIMEOUT_MS,
  pool = null,
  cacheTtlMs,
  historyCacheTtlMs = 6 * 60 * 60 * 1000
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Une fonction fetch valide est obligatoire.');
  }

  if (typeof reserveCall !== 'function') {
    throw new Error('La fonction de réservation du quota est obligatoire.');
  }

  if (!Number.isFinite(historyCacheTtlMs) || historyCacheTtlMs < 0) {
    throw new Error('Durée du cache historique Basketball invalide.');
  }

  // Protection temporaire contre les refus HTTP 429 de SportAPI.ai.
  let providerCooldownUntil = 0;

  async function requestJson(endpoint, label) {
    const now = Date.now();

    if (now < providerCooldownUntil) {
      const remainingMs = providerCooldownUntil - now;
      const error = new Error(
        `SportAPI.ai temporairement bloqué pour Basketball. Nouvelle tentative dans ${Math.ceil(remainingMs / 1000)} seconde(s).`
      );
      error.status = 429;
      error.retryAfterMs = remainingMs;
      throw error;
    }

    const apiKey = String(process.env.SPORTAPI_KEY || '').trim();

    if (!apiKey) {
      throw new Error('SPORTAPI_KEY absente de l’environnement.');
    }

    await reserveCall(`basketball-${label}`);

    const response = await fetchImpl(`${apiBase}${endpoint}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Api-Key': apiKey
      },
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response || !response.ok) {
      const status = response?.status ?? 502;
      const retryHeader = response?.headers?.get?.('retry-after');
      let retryAfterMs = 60 * 1000;

      if (retryHeader) {
        const seconds = Number(retryHeader);
        const retryDate = Date.parse(retryHeader);

        if (Number.isFinite(seconds) && seconds >= 0) {
          retryAfterMs = seconds * 1000;
        } else if (Number.isFinite(retryDate)) {
          retryAfterMs = Math.max(0, retryDate - Date.now());
        }
      }

      let providerMessage = '';

      if (typeof response?.text === 'function') {
        try {
          providerMessage = String(await response.text()).slice(0, 1000);
        } catch {
          providerMessage = '';
        }
      }

      if (status === 429) {
        providerCooldownUntil = Math.max(
          providerCooldownUntil,
          Date.now() + retryAfterMs
        );
      }

      const error = new Error(
        `SportAPI.ai a répondu HTTP ${status} pour Basketball (${label}).`
      );
      error.status = status;

      if (status === 429) {
        error.retryAfterMs = retryAfterMs;
      }

      if (providerMessage) {
        error.providerMessage = providerMessage;
      }

      throw error;
    }

    const payload = await response.json();

    if (!payload || payload.success !== true) {
      throw new Error(`Réponse SportAPI Basketball invalide (${label}).`);
    }

    return payload;
  }

  async function fetchGamesByDateUncached(date, options = {}) {
    const requestedDate = String(date || '').trim();

    const dateMatch = requestedDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);

    if (!dateMatch) {
      throw new Error('Date invalide : format AAAA-MM-JJ attendu.');
    }

    const [, year, month, day] = dateMatch;
    const dateMonth = Number(month);
    const dateDay = Number(day);
    const daysInMonth = new Date(Date.UTC(Number(year), dateMonth, 0)).getUTCDate();

    if (
      dateMonth < 1 || dateMonth > 12 ||
      dateDay < 1 || dateDay > daysInMonth
    ) {
      throw new Error('Date invalide : cette date n’existe pas dans le calendrier.');
    }

    const timezone = String(
      options.timezone === undefined || options.timezone === null
        ? 'Africa/Abidjan'
        : options.timezone
    ).trim();

    if (!timezone) {
      throw new Error('Fuseau horaire invalide : valeur vide.');
    }

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      throw new Error(`Fuseau horaire invalide : ${timezone}.`);
    }

    const league = String(options.league || '').trim();

    if (league.length > 100 || /[\u0000-\u001F\u007F]/.test(league)) {
      throw new Error('Filtre championnat invalide.');
    }

    const params = new URLSearchParams({ tz: timezone });

    if (league) {
      params.set('league', league);
    }

    const payload = await requestJson(
      `/basketball/games/date/${encodeURIComponent(requestedDate)}?${params}`,
      'fixtures'
    );

    if (!Array.isArray(payload.data)) {
      throw new Error('Liste des matchs Basketball absente ou invalide.');
    }

    const games = [];
    let rejected = 0;

    for (const item of payload.data) {
      const normalized = normalizeGame(item);

      if (normalized) {
        games.push(normalized);
      } else {
        rejected++;
      }
    }

    return {
      source: 'SportAPI.ai',
      sport: 'basketball',
      date: requestedDate,
      timezone,
      count: games.length,
      rejected,
      games
    };
  }

  const fixturesCache = pool ? createBasketballFixturesCache({
    pool,
    fetchFixtures: fetchGamesByDateUncached,
    ...(cacheTtlMs === undefined ? {} : { ttlMs: cacheTtlMs })
  }) : null;

  async function initializeFixturesCache() {
    if (fixturesCache) {
      await fixturesCache.initialize();
    }
  }

  async function fetchGamesByDate(date, options = {}) {
    const timezone = options.timezone === undefined || options.timezone === null
      ? 'Africa/Abidjan'
      : String(options.timezone).trim();
    const league = String(options.league || '').trim();

    // Le cache actuel est indexé uniquement par date.
    // Les requêtes personnalisées restent donc hors cache.
    if (
      !fixturesCache ||
      timezone !== 'Africa/Abidjan' ||
      league
    ) {
      return fetchGamesByDateUncached(date, options);
    }

    return fixturesCache.getFixtures(date, options);
  }


  function validateBasketballId(value, label) {
    const id = String(value ?? '').trim();
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      throw new Error(`Identifiant ${label} invalide.`);
    }
    return id;
  }

  async function fetchGameById(gameId) {
    const id = validateBasketballId(gameId, 'match');
    const payload = await requestJson(
      `/basketball/games/${encodeURIComponent(id)}`,
      'game-by-id'
    );

    const game = normalizeGame(payload.data);

    if (!game || game.id !== id) {
      throw new Error('Match Basketball absent ou identifiant invalide.');
    }

    return {
      source: 'SportAPI.ai',
      sport: 'basketball',
      game
    };
  }

  async function fetchGameStats(gameId) {
    const id = validateBasketballId(gameId, 'match');
    const payload = await requestJson(
      `/basketball/games/${encodeURIComponent(id)}/stats`,
      'game-stats'
    );
    const data = payload.data;

    if (
      !payload.game ||
      String(payload.game.id) !== id ||
      !data || typeof data !== 'object' || Array.isArray(data) ||
      !data.home || typeof data.home !== 'object' || Array.isArray(data.home) ||
      !data.away || typeof data.away !== 'object' || Array.isArray(data.away)
    ) {
      throw new Error('Statistiques collectives Basketball absentes ou invalides.');
    }

    for (const side of ['home', 'away']) {
      for (const [key, value] of Object.entries(data[side])) {
        if (value !== null && (value === '' || !Number.isFinite(Number(value)))) {
          throw new Error(`Statistique Basketball invalide : ${side}.${key}.`);
        }
      }
    }

    return {
      source: 'SportAPI.ai',
      sport: 'basketball',
      gameId: id,
      game: payload.game,
      stats: { home: data.home, away: data.away }
    };
  }

  async function fetchGamePlayers(gameId) {
    const id = validateBasketballId(gameId, 'match');
    const payload = await requestJson(
      `/basketball/games/${encodeURIComponent(id)}/players`,
      'game-players'
    );
    const data = payload.data;

    if (
      !payload.game ||
      String(payload.game.id) !== id ||
      !data || typeof data !== 'object' || Array.isArray(data) ||
      !Array.isArray(data.home) || !Array.isArray(data.away)
    ) {
      throw new Error('Statistiques individuelles Basketball absentes ou invalides.');
    }

    for (const side of ['home', 'away']) {
      for (const row of data[side]) {
        if (
          !row || typeof row !== 'object' || Array.isArray(row) ||
          !row.player || typeof row.player !== 'object' ||
          !Number.isSafeInteger(Number(row.player.id)) ||
          Number(row.player.id) <= 0 ||
          typeof row.player.name !== 'string' || !row.player.name.trim()
        ) {
          throw new Error(`Ligne joueur Basketball invalide : ${side}.`);
        }
      }
    }

    return {
      source: 'SportAPI.ai',
      sport: 'basketball',
      gameId: id,
      game: payload.game,
      players: { home: data.home, away: data.away }
    };
  }

  async function fetchTeamGamesUncached(teamId, options = {}) {
    const id = validateBasketballId(teamId, 'équipe');
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('Options d’historique Basketball invalides.');
    }

    const params = new URLSearchParams();
    if (options.season !== undefined && options.season !== null && String(options.season).trim()) {
      const season = String(options.season).trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(season)) throw new Error('Saison Basketball invalide.');
      params.set('season', season);
    }
    if (options.league !== undefined && options.league !== null && String(options.league).trim()) {
      const league = String(options.league).trim();
      if (!/^[A-Za-z0-9,_-]{1,120}$/.test(league)) throw new Error('Compétition Basketball invalide.');
      params.set('league', league);
    }
    if (options.limit !== undefined) {
      const limit = Number(options.limit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new Error('Limite historique Basketball invalide.');
      }
      params.set('limit', String(limit));
    }

    const query = params.toString();
    const payload = await requestJson(
      `/basketball/teams/${encodeURIComponent(id)}/games${query ? `?${query}` : ''}`,
      'team-games'
    );

    if (!payload.team || String(payload.team.id) !== id || !Array.isArray(payload.data)) {
      throw new Error('Historique Basketball absent ou invalide.');
    }

    return {
      source: 'SportAPI.ai',
      sport: 'basketball',
      team: payload.team,
      count: payload.data.length,
      games: payload.data
    };
  }

  const BASKETBALL_HISTORY_CACHE_TTL_MS = historyCacheTtlMs;
  const basketballHistoryCache = new Map();
  const basketballHistoryInFlight = new Map();

  async function fetchTeamGames(teamId, options = {}) {
    const id = validateBasketballId(teamId, 'équipe');

    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('Options d’historique Basketball invalides.');
    }

    const keyOptions = {
      season: options.season == null ? '' : String(options.season).trim(),
      league: options.league == null ? '' : String(options.league).trim(),
      limit: options.limit === undefined ? '' : String(options.limit)
    };
    const cacheKey = JSON.stringify([id, keyOptions]);
    const now = Date.now();

    const cached = basketballHistoryCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < BASKETBALL_HISTORY_CACHE_TTL_MS) {
      return { ...cached.payload, games: cached.payload.games.slice(), cached: true };
    }

    if (basketballHistoryInFlight.has(cacheKey)) {
      const result = await basketballHistoryInFlight.get(cacheKey);
      return { ...result, games: result.games.slice(), cached: true };
    }

    const operation = fetchTeamGamesUncached(id, options).then(payload => {
      basketballHistoryCache.set(cacheKey, {
        payload,
        fetchedAt: Date.now()
      });

      if (basketballHistoryCache.size > 500) {
        const oldestKey = basketballHistoryCache.keys().next().value;
        basketballHistoryCache.delete(oldestKey);
      }

      return payload;
    });

    basketballHistoryInFlight.set(cacheKey, operation);

    try {
      return await operation;
    } finally {
      if (basketballHistoryInFlight.get(cacheKey) === operation) {
        basketballHistoryInFlight.delete(cacheKey);
      }
    }
  }

  async function analyzeGame(game, options = {}) {
    if (!game || !game.home?.id || !game.away?.id) {
      throw new Error('Match Basketball incomplet pour analyse.');
    }

    const historyOptions = { limit: 100 };
    if (options.season) historyOptions.season = options.season;
    if (options.league) historyOptions.league = options.league;

    const [homeHistory, awayHistory, h2h] = await Promise.all([
      fetchTeamGames(game.home.id, historyOptions),
      fetchTeamGames(game.away.id, historyOptions),
      fetchHeadToHead(game.home.id, game.away.id)
    ]);

    return analyzeBasketballMatch({
      game,
      homeGames: homeHistory.games,
      awayGames: awayHistory.games,
      headToHead: h2h.games
    });
  }

  async function fetchHeadToHead(team1Id, team2Id) {
    const homeId = validateBasketballId(team1Id, 'première équipe');
    const awayId = validateBasketballId(team2Id, 'deuxième équipe');

    if (homeId === awayId) {
      throw new Error('Les deux équipes doivent être différentes.');
    }

    const payload = await requestJson(
      `/basketball/games/h2h/${encodeURIComponent(homeId)}/${encodeURIComponent(awayId)}`,
      'head-to-head'
    );

    if (!payload.teams || !Array.isArray(payload.data)) {
      throw new Error('Confrontations directes Basketball absentes ou invalides.');
    }

    return {
      source: 'SportAPI.ai',
      sport: 'basketball',
      teams: payload.teams,
      summary: payload.summary ?? null,
      count: payload.data.length,
      games: payload.data
    };
  }

  return {
    fetchGamesByDate,
    fetchGamesByDateFresh: fetchGamesByDateUncached,
    fetchGameById,
    fetchGameStats,
    fetchGamePlayers,
    fetchTeamGames,
    fetchHeadToHead,
    analyzeGame,
    initializeFixturesCache
  };
}

module.exports = {
  normalizeGame,
  createBasketballService,
  API_BASE,
  REQUEST_TIMEOUT_MS
};
