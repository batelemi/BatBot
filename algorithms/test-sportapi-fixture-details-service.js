'use strict';

const assert = require('node:assert/strict');

const {
  createSportApiFixtureDetailsService
} = require('./sportapi-fixture-details-service');

async function run() {
  const calls = [];
  const reservations = [];

  const mockFetch = async (url, options) => {
    calls.push({ url, options });

    if (url.endsWith('/fixtures/1001')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          fixture: {
            ht_home: 1,
            ht_away: 0,
            home_score: 2,
            away_score: 1,
            status: 'finished'
          }
        })
      };
    }

    if (url.endsWith('/stats')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          fixture_id: 1001,
          available: true,
          data: {
            home: {
              shots: 13,
              shots_on_target: 6,
              fouls: 12,
              yellow_cards: 1
            },
            away: {
              shots: 9,
              shots_on_target: 3,
              fouls: 15,
              yellow_cards: 2
            }
          }
        })
      };
    }

    if (url.endsWith('/events')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          fixture_id: 1001,
          data: [
            { event_type: 'goal', team_side: 'home', minute: "25'" }
          ]
        })
      };
    }

    throw new Error(`URL inattendue : ${url}`);
  };

  const service = createSportApiFixtureDetailsService({
    fetchImpl: mockFetch,
    reserveCall: async label => reservations.push(label),
    apiBase: 'https://test.sportapi.ai/api'
  });

  const result = await service.fetchFixtureDetails(
    1001,
    'FAUSSE_CLE_DE_TEST'
  );

  assert.equal(result.fixture.ht_home, 1);
  assert.equal(result.fixture.ht_away, 0);
  assert.equal(result.fixture.home_score, 2);
  assert.equal(result.fixture.away_score, 1);
  assert.equal(result.fixture.status, 'finished');

  assert.equal(result.statistics.home.shots, 13);
  assert.equal(result.statistics.away.shots_on_target, 3);

  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].event_type, 'goal');

  assert.deepEqual(result.availability, {
    fixture: true,
    statistics: true,
    events: true
  });

  assert.equal(calls.length, 3);

  assert.deepEqual(reservations, [
    'fixture-details',
    'fixture-stats',
    'fixture-events'
  ]);

  for (const call of calls) {
    assert.equal(
      call.options.headers['X-Api-Key'],
      'FAUSSE_CLE_DE_TEST'
    );
  }

  console.log('OK : informations du match et scores de mi-temps récupérés.');
  console.log('OK : statistiques et événements récupérés.');
  console.log('OK : trois réservations de quota effectuées.');
  console.log('OK : clé API transmise sur les trois appels.');

  await assert.rejects(
    () => service.fetchFixtureDetails('abc', 'TEST'),
    /Identifiant numérique/
  );

  console.log('OK : identifiants invalides refusés.');

  const noKeyService = createSportApiFixtureDetailsService({
    fetchImpl: mockFetch,
    reserveCall: async () => {}
  });

  await assert.rejects(
    () => noKeyService.fetchFixtureDetails(1001, ''),
    /SPORTAPI_KEY absente/
  );

  console.log('OK : clé API absente refusée.');

  const unavailableService = createSportApiFixtureDetailsService({
    fetchImpl: async url => ({
      ok: true,
      status: 200,
      json: async () => {
        if (url.endsWith('/fixtures/1002')) {
          return {
            success: true,
            fixture: {
              ht_home: null,
              ht_away: null,
              home_score: null,
              away_score: null,
              status: 'scheduled'
            }
          };
        }

        if (url.endsWith('/stats')) {
          return {
            success: true,
            fixture_id: 1002,
            available: false,
            data: null
          };
        }

        return {
          success: true,
          fixture_id: 1002,
          data: []
        };
      }
    }),
    reserveCall: async () => {},
    apiBase: 'https://test.sportapi.ai/api'
  });

  const unavailable = await unavailableService.fetchFixtureDetails(
    1002,
    'TEST'
  );

  assert.equal(unavailable.statistics, null);
  assert.equal(unavailable.availability.fixture, true);
  assert.equal(unavailable.availability.statistics, false);
  assert.equal(unavailable.availability.events, true);

  console.log('OK : statistiques indisponibles correctement signalées.');

  const invalidFixtureService = createSportApiFixtureDetailsService({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        fixture: null
      })
    }),
    reserveCall: async () => {},
    apiBase: 'https://test.sportapi.ai/api'
  });

  await assert.rejects(
    () => invalidFixtureService.fetchFixtureDetails(1003, 'TEST'),
    /Informations détaillées du match invalides/
  );

  console.log('OK : informations de match invalides refusées.');

  const failedService = createSportApiFixtureDetailsService({
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      json: async () => ({})
    }),
    reserveCall: async () => {},
    apiBase: 'https://test.sportapi.ai/api'
  });

  await assert.rejects(
    () => failedService.fetchFixtureDetails(1004, 'TEST'),
    /HTTP 429/
  );

  console.log('OK : erreurs HTTP détectées.');
  const mismatchCalls = [];

  const mismatchService = createSportApiFixtureDetailsService({
    fetchImpl: async url => {
      mismatchCalls.push(url);

      if (url.endsWith('/fixtures/1006')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            fixture: { status: 'finished' }
          })
        };
      }

      if (url.endsWith('/stats')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            fixture_id: 9999,
            available: false,
            data: null
          })
        };
      }

      throw new Error('L’endpoint événements ne devait pas être appelé.');
    },
    reserveCall: async () => {},
    apiBase: 'https://test.sportapi.ai/api'
  });

  await assert.rejects(
    () => mismatchService.fetchFixtureDetails(1006, 'TEST'),
    /Identifiant du match incorrect/
  );

  assert.equal(mismatchCalls.length, 2);
  console.log('OK : statistiques d’un autre match refusées.');

  console.log('TOUS LES TESTS DU SERVICE SONT RÉUSSIS.');
  const quotaBlockedCalls = [];

  const quotaBlockedService = createSportApiFixtureDetailsService({
    fetchImpl: async (...args) => {
      quotaBlockedCalls.push(args);
      throw new Error('Le réseau ne doit pas être appelé.');
    },
    reserveCall: async () => {
      throw new Error('QUOTA ÉPUISÉ');
    },
    apiBase: 'https://test.sportapi.ai/api'
  });

  await assert.rejects(
    () => quotaBlockedService.fetchFixtureDetails(1005, 'TEST'),
    /QUOTA ÉPUISÉ/
  );

  assert.equal(quotaBlockedCalls.length, 0);
  console.log('OK : quota refusé, aucun appel réseau effectué.');
}

run().catch(error => {
  console.error('ÉCHEC DU TEST :', error);
  process.exitCode = 1;
});
