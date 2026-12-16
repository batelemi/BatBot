'use strict';

const API_BASE = 'https://sportapi.ai/api';
const REQUEST_TIMEOUT_MS = 15000;

const { reserveSportApiCall } = require('./sportapi-quota');

function createSportApiFixtureDetailsService({
  fetchImpl = globalThis.fetch,
  reserveCall = reserveSportApiCall,
  apiBase = API_BASE,
  timeoutMs = REQUEST_TIMEOUT_MS
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Une fonction fetch valide est obligatoire.');
  }

  if (typeof reserveCall !== 'function') {
    throw new Error('La fonction de réservation du quota est obligatoire.');
  }

  async function requestJson(path, apiKey, label) {
    await reserveCall(label);

    const response = await fetchImpl(`${apiBase}${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Api-Key': apiKey
      },
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response || !response.ok) {
      const status = response?.status ?? 'inconnu';
      throw new Error(`SportAPI.ai a répondu HTTP ${status} pour ${label}.`);
    }

    const payload = await response.json();

    if (!payload || payload.success !== true) {
      throw new Error(`Réponse SportAPI.ai invalide pour ${label}.`);
    }

    return payload;
  }

  async function fetchFixtureDetails(fixtureId, apiKey) {
    const id = String(fixtureId ?? '').trim();

    if (!id || !/^\d+$/.test(id)) {
      throw new Error('Identifiant numérique SportAPI du match invalide.');
    }

    const key = String(apiKey || process.env.SPORTAPI_KEY || '').trim();

    if (!key) {
      throw new Error('SPORTAPI_KEY absente de l’environnement.');
    }

    const fixturePayload = await requestJson(
      `/fixtures/${encodeURIComponent(id)}`,
      key,
      'fixture-details'
    );

    const fixture = fixturePayload.fixture;

    if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
      throw new Error('Informations détaillées du match invalides.');
    }

    const statsPayload = await requestJson(
      `/fixtures/${encodeURIComponent(id)}/stats`,
      key,
      'fixture-stats'
    );

    if (String(statsPayload.fixture_id) !== id) {
      throw new Error('Identifiant du match incorrect dans les statistiques SportAPI.');
    }

    let statistics = null;
    let statisticsAvailable = false;

    if (statsPayload.available === true) {
      const data = statsPayload.data;

      if (
        !data ||
        typeof data !== 'object' ||
        !data.home ||
        !data.away ||
        typeof data.home !== 'object' ||
        typeof data.away !== 'object'
      ) {
        throw new Error('Statistiques SportAPI incomplètes ou invalides.');
      }

      statistics = {
        home: data.home,
        away: data.away
      };

      statisticsAvailable = true;
    } else if (statsPayload.available !== false) {
      throw new Error('Indicateur de disponibilité des statistiques absent.');
    }

    const eventsPayload = await requestJson(
      `/fixtures/${encodeURIComponent(id)}/events`,
      key,
      'fixture-events'
    );

    if (String(eventsPayload.fixture_id) !== id) {
      throw new Error('Identifiant du match incorrect dans les événements SportAPI.');
    }

    if (!Array.isArray(eventsPayload.data)) {
      throw new Error('Liste des événements SportAPI invalide.');
    }

    for (const event of eventsPayload.data) {
      if (
        !event ||
        typeof event !== 'object' ||
        Array.isArray(event) ||
        typeof event.event_type !== 'string' ||
        !event.event_type.trim() ||
        !['home', 'away'].includes(event.team_side) ||
        typeof event.minute !== 'string' ||
        !event.minute.trim()
      ) {
        throw new Error('Structure d’un événement SportAPI invalide.');
      }
    }

    return {
      fixture,
      statistics,
      events: eventsPayload.data,
      availability: {
        fixture: true,
        statistics: statisticsAvailable,
        events: true
      }
    };
  }

  return {
    fetchFixtureDetails
  };
}

module.exports = {
  createSportApiFixtureDetailsService,
  API_BASE,
  REQUEST_TIMEOUT_MS
};
