'use strict';

const assert = require('node:assert/strict');

const {
  settleBasketballDailyPublications
} = require('./basketball-daily-publications');

const DATE = '2026-12-30';

function makePick(gameId, outcome = 'HOME_WIN') {
  return {
    gameId: String(gameId),
    status: 'PENDING',
    prediction: {
      market: 'MONEYLINE',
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
    outboxEvents: []
  };

  let transactionSnapshot = null;

  const client = {
    async query(sql, params = []) {
      if (sql.trim() === 'BEGIN') {
        transactionSnapshot = {
          picks: structuredClone(state.picks),
          updateCount: state.updateCount,
          outboxEvents: structuredClone(state.outboxEvents)
        };
        return { rows: [] };
      }

      if (sql.trim() === 'COMMIT') {
        transactionSnapshot = null;
        return { rows: [] };
      }

      if (sql.trim() === 'ROLLBACK') {
        if (transactionSnapshot) {
          state.picks = transactionSnapshot.picks;
          state.updateCount = transactionSnapshot.updateCount;
          state.outboxEvents = transactionSnapshot.outboxEvents;
          transactionSnapshot = null;
        }
        return { rows: [] };
      }
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }

      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }

      if (sql.includes('SELECT publication_date, published_picks')) {
        return {
          rows: [{
            publication_date: DATE,
            published_picks: state.picks
          }]
        };
      }

      if (sql.includes('UPDATE batbot_basketball_daily_publications')) {
        state.picks = JSON.parse(params[1]);
        state.updateCount++;
        return { rows: [] };
      }

      if (sql.includes('INSERT INTO batbot_basketball_push_outbox')) {
        state.outboxEvents.push(params);
        return { rows: [], rowCount: 1 };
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
  const picks = [
    makePick('2001', 'HOME_WIN'),
    makePick('2001', 'AWAY_WIN'),
    makePick('2002', 'HOME_WIN'),
    makePick('2003', 'HOME_WIN'),
    makePick('2004', 'HOME_WIN'),
    makePick('2005', 'HOME_WIN')
  ];

  const pool = createMockPool(picks);

  const dateGames = [
    makeGame('2001', 'POST'),
    makeGame('2005', 'POST')
  ];

  const idCalls = [];

  const service = {
    async fetchGamesByDateFresh(date, options) {
      assert.equal(date, DATE);
      assert.equal(options.timezone, 'Africa/Abidjan');
      return { games: dateGames };
    },

    async fetchGameById(gameId) {
      const id = String(gameId);
      idCalls.push(id);

      if (id === '2001') {
        return {
          game: makeGame('2001', 'FT', 90, 80)
        };
      }

      if (id === '2002') {
        return {
          game: makeGame('2002', 'FT', 70, 85)
        };
      }

      if (id === '2003') {
        return {
          game: makeGame('9999', 'FT', 100, 70)
        };
      }

      if (id === '2004') {
        throw new Error('Erreur API simulée pour 2004.');
      }

      if (id === '2005') {
        return {
          game: makeGame('2005', 'POST')
        };
      }

      throw new Error(`Identifiant inattendu : ${id}`);
    }
  };

  const result = await settleBasketballDailyPublications(pool, service);

  assert.equal(result.checkedDates, 1);
  assert.equal(result.settled, 3);
  assert.equal(result.postponed, 1);

  assert.equal(idCalls.filter(id => id === '2001').length, 1);
  assert.deepEqual(
    [...idCalls].sort(),
    ['2001', '2002', '2003', '2004', '2005']
  );

  const byId = new Map(
    pool.state.picks.map((pick, index) => [`${pick.gameId}-${index}`, pick])
  );

  assert.equal(pool.state.picks[0].status, 'WON');
  assert.equal(pool.state.picks[1].status, 'LOST');
  assert.equal(pool.state.picks[2].status, 'LOST');
  assert.equal(pool.state.picks[3].status, 'PENDING');
  assert.equal(pool.state.picks[4].status, 'PENDING');
  assert.equal(pool.state.picks[5].status, 'POSTPONED');

  assert.equal(pool.state.updateCount, 1);

  console.log('OK : match reporté puis terminé retrouvé par identifiant.');
  console.log('OK : match absent de la liste quotidienne retrouvé.');
  console.log('OK : un seul appel individuel pour deux pronostics du même match.');
  console.log('OK : identifiant incorrect refusé.');
  console.log('OK : erreur API isolée sans bloquer les autres matchs.');
  console.log('OK : match toujours reporté conservé en POSTPONED.');
  console.log('TOUS LES TESTS DES MATCHS REPROGRAMMÉS SONT RÉUSSIS.');
}

main().catch(error => {
  console.error('ÉCHEC TEST MATCHS REPROGRAMMÉS :', error);
  process.exitCode = 1;
});
