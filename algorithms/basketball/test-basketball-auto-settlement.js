'use strict';

const assert = require('node:assert/strict');

const {
  settleBasketballDailyPublications
} = require('./basketball-daily-publications');

const DATE = '2026-12-30';

function makePick(gameId, market = 'MONEYLINE', outcome = 'HOME_WIN') {
  return {
    gameId: String(gameId),
    status: 'PENDING',
    prediction: {
      market,
      outcome,
      line: null
    }
  };
}

function makeGame(id, status, homeScore = null, awayScore = null) {
  return {
    id: String(id),
    status,
    home: { score: homeScore },
    away: { score: awayScore }
  };
}

function createMockPool(initialPicks) {
  const state = {
    picks: structuredClone(initialPicks),
    updateCount: 0,
    queries: []
  };

  const client = {
    async query(sql, params = []) {
      state.queries.push(sql);

      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }

      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }

      if (sql.includes('SELECT publication_date, published_picks')) {
        return {
          rows: [{
            publication_date: new Date(`${DATE}T00:00:00.000Z`),
            published_picks: state.picks
          }]
        };
      }

      if (sql.includes('UPDATE batbot_basketball_daily_publications')) {
        state.picks = JSON.parse(params[1]);
        state.updateCount++;
        return { rows: [] };
      }

      throw new Error(`Requête SQL inattendue : ${sql}`);
    },

    release() {}
  };

  return {
    state,
    async connect() {
      return client;
    },
    async query(sql, params = []) {
      return client.query(sql, params);
    }
  };
}

async function main() {
  const initialPicks = [
    makePick('1001', 'MONEYLINE', 'HOME_WIN'),
    makePick('1002', 'MONEYLINE', 'HOME_WIN'),
    makePick('1003', 'MONEYLINE', 'HOME_WIN'),
    makePick('1004', 'MONEYLINE', 'HOME_WIN'),
    makePick('1005', 'MONEYLINE', 'HOME_WIN')
  ];

  const pool = createMockPool(initialPicks);

  const games = [
    makeGame('1001', 'FT', 90, 80),
    makeGame('1002', 'FT', 70, 85),
    makeGame('1003', 'FT', 80, 80),
    makeGame('1004', 'POST'),
    makeGame('1005', 'CANC')
  ];

  let apiCalls = 0;

  const service = {
    async fetchGamesByDateFresh(date, options) {
      apiCalls++;
      assert.equal(date, DATE);
      assert.equal(options.timezone, 'Africa/Abidjan');
      return { games };
    }
  };

  const first = await settleBasketballDailyPublications(pool, service);

  assert.equal(first.checkedDates, 1);
  assert.equal(first.settled, 3);
  assert.equal(first.postponed, 1);
  assert.equal(first.cancelled, 1);
  assert.equal(pool.state.updateCount, 1);

  const byId = new Map(
    pool.state.picks.map(pick => [pick.gameId, pick])
  );

  assert.equal(byId.get('1001').status, 'WON');
  assert.equal(byId.get('1001').result.homeScore, 90);
  assert.equal(byId.get('1001').result.awayScore, 80);

  assert.equal(byId.get('1002').status, 'LOST');
  assert.equal(byId.get('1003').status, 'VOID');
  assert.equal(byId.get('1004').status, 'POSTPONED');
  assert.equal(byId.get('1005').status, 'CANCELLED');

  console.log('OK : pronostic gagnant réglé.');
  console.log('OK : pronostic perdant réglé.');
  console.log('OK : match nul remboursé (VOID).');
  console.log('OK : match reporté identifié.');
  console.log('OK : match annulé identifié.');

  const second = await settleBasketballDailyPublications(pool, service);

  assert.equal(second.checkedDates, 1);
  assert.equal(second.settled, 0);
  assert.equal(second.postponed, 0);
  assert.equal(second.cancelled, 0);

  // Seul le match reporté est encore vérifié ; aucun nouveau règlement
  // ne doit être enregistré si son statut n'a pas changé.
  assert.equal(pool.state.updateCount, 1);
  assert.equal(apiCalls, 2);

  console.log('OK : aucun double règlement au deuxième passage.');
  console.log('OK : les résultats sont conservés dans published_picks.');
  console.log('TOUS LES TESTS DU RÈGLEMENT AUTOMATIQUE BASKETBALL SONT RÉUSSIS.');
}

main().catch(error => {
  console.error('ÉCHEC TEST BASKETBALL AUTO SETTLEMENT :', error);
  process.exitCode = 1;
});
