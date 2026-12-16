'use strict';

const assert = require('node:assert/strict');
const {
  setSportApiFixtureDetailsCache,
  loadCachedHistoricalDetails
} = require('./sportapi-odds-service');

async function main() {
  const calls = [];

  const fakeCache = {
    async getFreshCachedFixtureDetails(fixtureId) {
      calls.push(String(fixtureId));

      if (String(fixtureId) === '1001') {
        return {
          fixture: { ht_home: 1, ht_away: 0, home_score: 2, away_score: 1 },
          statistics: {
            home: { shots: 12, shots_on_target: 5 },
            away: { shots: 8, shots_on_target: 3 }
          },
          events: [{ event_type: 'goal', team_side: 'home', minute: 25 }],
          availability: { fixture: true, statistics: true, events: true }
        };
      }

      if (String(fixtureId) === '1002') {
        return {
          fixture: { ht_home: 0, ht_away: 0, home_score: 1, away_score: 0 },
          statistics: null,
          events: null,
          availability: { fixture: true, statistics: false, events: false }
        };
      }

      return null;
    }
  };

  setSportApiFixtureDetailsCache(fakeCache);

  const teamStats = {
    historyFixtures: [
      { fixtureId: '1001', side: 'home', homeScore: 2, awayScore: 1 },
      { fixtureId: '1001', side: 'home', homeScore: 2, awayScore: 1 },
      { fixtureId: '1002', side: 'away', homeScore: 1, awayScore: 0 },
      { fixtureId: '1003', side: 'home', homeScore: 0, awayScore: 0 }
    ]
  };

  const details = await loadCachedHistoricalDetails(teamStats);

  assert.equal(details.length, 2, 'Seuls les matchs présents dans le cache doivent être retournés.');
  assert.deepEqual(calls.sort(), ['1001', '1002', '1003']);
  assert.equal(details[0].fixtureId, '1001');
  assert.equal(details[0].statistics.home.shots, 12);
  assert.equal(details[0].events.length, 1);
  assert.equal(details[1].fixtureId, '1002');
  assert.equal(details[1].statistics, null);
  assert.equal(details[1].events, null);

  const enrichmentCalls = [];
  const enrichmentCache = {
    async getFreshCachedFixtureDetails(fixtureId) {
      return null;
    },
    async getFixtureDetails(fixtureId, apiKey) {
      enrichmentCalls.push({ fixtureId: String(fixtureId), apiKey });
      return {
        fixture: { ht_home: 1, ht_away: 0, home_score: 2, away_score: 0 },
        statistics: { home: { shots: 10 }, away: { shots: 5 } },
        events: [],
        availability: { fixture: true, statistics: true, events: true }
      };
    }
  };

  setSportApiFixtureDetailsCache(enrichmentCache);

  const sharedBudget = { remaining: 1, apiKey: 'test-key-not-real' };

  const [homeEnriched, awayEnriched] = await Promise.all([
    loadCachedHistoricalDetails({
      historyFixtures: [{ fixtureId: '2001', side: 'home', homeScore: 2, awayScore: 0 }]
    }, sharedBudget),
    loadCachedHistoricalDetails({
      historyFixtures: [{ fixtureId: '2002', side: 'away', homeScore: 0, awayScore: 1 }]
    }, sharedBudget)
  ]);

  assert.equal(homeEnriched.length, 1, 'Le match historique manquant doit être enrichi.');
  assert.equal(awayEnriched.length, 0, 'Le budget partagé doit bloquer une deuxième récupération.');
  assert.deepEqual(enrichmentCalls, [{ fixtureId: '2001', apiKey: 'test-key-not-real' }]);
  assert.equal(sharedBudget.remaining, 0);

  console.log('TEST DÉTAILS HISTORIQUES EN CACHE : OK');
  console.log('Déduplication, données disponibles et matchs absents : OK');
  console.log('Aucun appel réseau SportAPI et aucune modification PostgreSQL.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
