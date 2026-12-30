'use strict';

const assert = require('node:assert/strict');

const {
  prepareBasketballDailyPicks,
  publishBasketballDailyPicks,
  getActiveBasketballDailyPicks,
  LOCK_ID,
  RETRY_INTERVAL_MS
} = require('./basketball-daily-publications');

const date = '2026-12-30';

function createMockPool() {
  const state = {
    status: null,
    prepared: [],
    published: [],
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

      if (sql.includes('SELECT status, published_picks, next_retry_at')) {
        return {
          rows: state.status
            ? [{
                status: state.status,
                published_picks: state.published,
                next_retry_at: state.nextRetryAt || null
              }]
            : []
        };
      }

      if (sql.includes('INSERT INTO')) {
        state.status = 'PREPARING';
        return { rows: [] };
      }

      if (sql.includes('SET status = $2')) {
        state.status = params[1];
        state.prepared = JSON.parse(params[2]);
        return { rows: [] };
      }

      if (sql.includes("SET status = 'PUBLISHED'")) {
        if (state.status !== 'READY' || !state.prepared.length) {
          return { rows: [] };
        }

        state.status = 'PUBLISHED';
        state.published = state.prepared;

        return {
          rows: [{ published_picks: state.published }]
        };
      }

      return { rows: [] };
    },

    release() {}
  };

  return {
    state,
    async connect() {
      return client;
    },
    async query(sql, params = []) {
      state.queries.push(sql);

      if (sql.includes('SELECT publication_date, published_picks')) {
        return {
          rows: state.status === 'PUBLISHED'
            ? [{
                publication_date: date,
                published_picks: state.published,
                published_at: new Date()
              }]
            : []
        };
      }

      return { rows: [] };
    }
  };
}

function createGame(id = '900') {
  return {
    id,
    start: new Date(Date.now() + 3600000).toISOString(),
    status: 'NS',
    eligibility: { scheduled: true },
    league: { id: '1', name: 'Test League' },
    home: {
      id: '10',
      name: 'Home Team',
      logo: null
    },
    away: {
      id: '20',
      name: 'Away Team',
      logo: null
    }
  };
}

function createService(analysis) {
  return {
    async fetchGamesByDate() {
      return {
        games: [createGame()]
      };
    },
    async analyzeGame() {
      return analysis;
    }
  };
}

async function main() {
  assert.equal(LOCK_ID, 728451907);
  assert.equal(RETRY_INTERVAL_MS, 1800000);

  const validAnalysis = {
    ok: true,
    status: 'READY',
    prediction: {
      market: 'MONEYLINE',
      line: null,
      selection: 'Home Team',
      outcome: 'HOME',
      probability: 0.72,
      confidence: 'MODÉRÉE'
    },
    projection: {
      homePoints: 110,
      awayPoints: 102,
      totalPoints: 212,
      margin: 8
    },
    probabilities: {
      homeWin: 0.72,
      awayWin: 0.28
    },
    dataQuality: {}
  };

  const pool = createMockPool();

  const prepared = await prepareBasketballDailyPicks(
    pool,
    createService(validAnalysis),
    date
  );

  assert.equal(prepared.status, 'READY');
  assert.equal(prepared.count, 1);
  assert.equal(pool.state.prepared[0].gameId, '900');
  assert.equal(pool.state.prepared[0].prediction.probability, 0.72);

  const published = await publishBasketballDailyPicks(pool, date);

  assert.equal(published.published, true);
  assert.equal(published.count, 1);

  const active = await getActiveBasketballDailyPicks(pool, date);

  assert.equal(active.published, true);
  assert.equal(active.picks.length, 1);

  const invalidPool = createMockPool();

  const rejected = await prepareBasketballDailyPicks(
    invalidPool,
    createService({
      ok: false,
      status: 'NO_QUALIFIED_MARKET',
      prediction: null
    }),
    date
  );

  assert.equal(rejected.status, 'EMPTY');
  assert.equal(rejected.count, 0);

  const invalidProbabilityPool = createMockPool();

  const invalidProbability = await prepareBasketballDailyPicks(
    invalidProbabilityPool,
    createService({
      ok: true,
      status: 'READY',
      prediction: {
        market: 'MONEYLINE',
        selection: 'Home Team',
        probability: 72
      }
    }),
    date
  );

  assert.equal(invalidProbability.status, 'EMPTY');
  assert.equal(invalidProbability.count, 0);

  const retryPool = createMockPool();
  retryPool.state.status = 'EMPTY';
  retryPool.state.nextRetryAt = new Date(Date.now() + 60000).toISOString();

  let earlyAnalysisCalls = 0;
  const earlyService = {
    async fetchGamesByDate() {
      return { games: [createGame()] };
    },
    async analyzeGame() {
      earlyAnalysisCalls++;
      return validAnalysis;
    }
  };

  const earlyRetry = await prepareBasketballDailyPicks(
    retryPool,
    earlyService,
    date
  );

  assert.equal(earlyRetry.status, 'EMPTY');
  assert.equal(earlyRetry.skipped, true);
  assert.equal(earlyAnalysisCalls, 0);

  retryPool.state.nextRetryAt = new Date(Date.now() - 60000).toISOString();

  let lateAnalysisCalls = 0;
  const lateService = {
    async fetchGamesByDate() {
      return { games: [createGame()] };
    },
    async analyzeGame() {
      lateAnalysisCalls++;
      return validAnalysis;
    }
  };

  const lateRetry = await prepareBasketballDailyPicks(
    retryPool,
    lateService,
    date
  );

  assert.equal(lateRetry.status, 'READY');
  assert.equal(lateAnalysisCalls, 1);

  console.log('OK : verrou Basketball indépendant.');
  console.log('OK : prédiction admissible préparée.');
  console.log('OK : publication et lecture validées.');
  console.log('OK : prédiction non admissible rejetée.');
  console.log('OK : probabilité invalide rejetée.');
  console.log('OK : délai de reprise de 30 minutes respecté.');
  console.log('Tous les tests Basketball Daily Publications sont passés.');
}

main().catch(error => {
  console.error('ÉCHEC TEST BASKETBALL DAILY PUBLICATIONS :', error);
  process.exitCode = 1;
});
