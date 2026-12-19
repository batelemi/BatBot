'use strict';

const assert = require('node:assert/strict');
const {
  createFixtureDetailsCache
} = require('./sportapi-fixture-details-cache');

function createFakePool() {
  const rows = new Map();
  let initialized = false;

  function readRow(id) {
    const row = rows.get(id);
    return row ? { ...row } : null;
  }

  function createClient() {
    return {
      async query(sql, params = []) {
        if (sql.includes('pg_advisory_lock')) {
          return { rows: [{ pg_advisory_lock: true }] };
        }

        if (sql.includes('pg_advisory_unlock')) {
          return { rows: [{ pg_advisory_unlock: true }] };
        }

        if (sql.includes('SELECT fixture, statistics, events, availability')) {
          const row = readRow(params[0]);
          return { rows: row ? [row] : [] };
        }

        if (sql.includes('INSERT INTO sportapi_fixture_details_cache')) {
          rows.set(params[0], {
            fixture: JSON.parse(params[1]),
            statistics: JSON.parse(params[2]),
            events: JSON.parse(params[3]),
            availability: JSON.parse(params[4]),
            fetched_at: new Date()
          });

          return { rows: [], rowCount: 1 };
        }

        throw new Error(`Requête SQL inattendue : ${sql}`);
      },

      release() {}
    };
  }

  return {
    rows,

    async query(sql, params = []) {
      if (sql.includes('CREATE TABLE IF NOT EXISTS sportapi_fixture_details_cache')) {
        initialized = true;
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('ALTER TABLE sportapi_fixture_details_cache')) {
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('SELECT fixture, statistics, events, availability')) {
        const row = readRow(params[0]);
        return { rows: row ? [row] : [] };
      }

      throw new Error(`Requête SQL inattendue : ${sql}`);
    },

    async connect() {
      if (!initialized) {
        throw new Error('Le cache doit être initialisé avant utilisation.');
      }

      return createClient();
    }
  };
}

function deferred() {
  let resolve;

  const promise = new Promise(r => {
    resolve = r;
  });

  return { promise, resolve };
}

function sampleDetails() {
  return {
    fixture: {
      ht_home: 1,
      ht_away: 0,
      home_score: 2,
      away_score: 1,
      status: 'finished'
    },
    statistics: {
      home: {
        shots: 12,
        shots_on_target: 5,
        fouls: 10,
        yellow_cards: 2
      },
      away: {
        shots: 8,
        shots_on_target: 3,
        fouls: 14,
        yellow_cards: 1
      }
    },
    events: [
      {
        event_type: 'goal',
        team_side: 'home',
        minute: 25
      },
      {
        event_type: 'yellow_card',
        team_side: 'away',
        minute: 42
      }
    ],
    availability: {
      fixture: true,
      statistics: true,
      events: true
    }
  };
}

async function main() {
  const pool = createFakePool();
  let calls = 0;

  const cache = createFixtureDetailsCache({
    pool,
    fetchDetails: async id => {
      calls++;
      assert.equal(id, '1001');
      return sampleDetails();
    }
  });

  await cache.initialize();

  const first = await cache.getFixtureDetails('1001', 'test-key');

  assert.deepEqual(first, sampleDetails());
  assert.equal(calls, 1);
  console.log('OK : statistiques et événements récupérés.');

  const second = await cache.getFixtureDetails('1001', 'test-key');

  assert.deepEqual(second, first);
  assert.equal(calls, 1);
  console.log('OK : données réutilisées depuis la mémoire.');

  cache.clearMemoryCache();

  const secondInstance = createFixtureDetailsCache({
    pool,
    fetchDetails: async () => {
      calls++;
      return sampleDetails();
    }
  });

  const persisted = await secondInstance.getFixtureDetails('1001', 'test-key');

  assert.deepEqual(persisted, first);
  assert.equal(calls, 1);
  console.log('OK : données réutilisées depuis PostgreSQL.');

  const gate = deferred();
  let concurrentCalls = 0;

  const concurrentCache = createFixtureDetailsCache({
    pool,
    fetchDetails: async () => {
      concurrentCalls++;
      return gate.promise;
    }
  });

  const request1 = concurrentCache.getFixtureDetails('2002', 'test-key');
  const request2 = concurrentCache.getFixtureDetails('2002', 'test-key');

  await new Promise(resolve => setImmediate(resolve));
  gate.resolve(sampleDetails());

  const [result1, result2] = await Promise.all([request1, request2]);

  assert.deepEqual(result1, result2);
  assert.equal(concurrentCalls, 1);
  console.log('OK : appels simultanés regroupés.');

  pool.rows.set('3003', {
    fixture: sampleDetails().fixture,
    statistics: sampleDetails().statistics,
    events: sampleDetails().events,
    availability: sampleDetails().availability,
    fetched_at: new Date(Date.now() - 10 * 60 * 60 * 1000)
  });

  const fallbackCache = createFixtureDetailsCache({
    pool,
    fetchDetails: async () => {
      throw new Error('Panne SportAPI simulée');
    }
  });

  const fallback = await fallbackCache.getFixtureDetails('3003', 'test-key');

  assert.deepEqual(fallback, sampleDetails());
  console.log('OK : anciennes données conservées après une panne.');

  const unavailableCache = createFixtureDetailsCache({
    pool,
    fetchDetails: async () => ({
      statistics: null,
      events: null,
      availability: {
        statistics: false,
        events: false
      }
    })
  });

  const unavailable = await unavailableCache.getFixtureDetails('4004', 'test-key');

  assert.equal(unavailable.statistics, null);
  assert.equal(unavailable.events, null);
  assert.equal(unavailable.availability.statistics, false);
  assert.equal(unavailable.availability.events, false);
  console.log('OK : données indisponibles distinguées des valeurs nulles.');

  const invalidIds = ['', '   ', null, undefined];

  for (const id of invalidIds) {
    await assert.rejects(
      () => cache.getFixtureDetails(id, 'test-key'),
      /Identifiant SportAPI du match manquant/
    );
  }

  assert.equal(
    await cache.getFreshCachedFixtureDetails(''),
    null
  );

  console.log('OK : identifiants invalides refusés.');

  cache.clearMemoryCache();

  const fresh = await cache.getFreshCachedFixtureDetails('1001');
  assert.deepEqual(fresh, sampleDetails());

  assert.equal(
    await cache.getFreshCachedFixtureDetails('9999'),
    null
  );

  console.log('OK : lecture des données fraîches sans appel API.');

  const partialPool = createFakePool();
  let partialCalls = 0;

  const partialCache = createFixtureDetailsCache({
    pool: partialPool,
    ttlMs: 20,
    fetchDetails: async () => {
      partialCalls++;
      return {
        statistics: null,
        events: [],
        availability: {
          statistics: false,
          events: true
        }
      };
    }
  });

  await partialCache.initialize();
  await partialCache.getFixtureDetails('5005', 'test-key');
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(
    await partialCache.getFreshCachedFixtureDetails('5005'),
    null
  );

  await partialCache.getFixtureDetails('5005', 'test-key');
  assert.equal(partialCalls, 2);

  console.log('OK : données partielles expirées après le délai réduit.');

  const completePool = createFakePool();
  let completeCalls = 0;

  const completeCache = createFixtureDetailsCache({
    pool: completePool,
    ttlMs: 1000,
    fetchDetails: async () => {
      completeCalls++;
      return sampleDetails();
    }
  });

  await completeCache.initialize();
  await completeCache.getFixtureDetails('6006', 'test-key');
  await new Promise(resolve => setTimeout(resolve, 30));

  const completeFresh =
    await completeCache.getFreshCachedFixtureDetails('6006');

  assert.deepEqual(completeFresh, sampleDetails());
  assert.equal(completeCalls, 1);

  console.log('OK : données complètes conservées pendant leur TTL.');
  const finishedPool = createFakePool();
  let finishedCalls = 0;
  const finishedDetails = sampleDetails();
  finishedDetails.fixture.status = 'FT';

  const finishedCache = createFixtureDetailsCache({
    pool: finishedPool,
    ttlMs: 20,
    fetchDetails: async () => {
      finishedCalls++;
      return finishedDetails;
    }
  });

  await finishedCache.initialize();
  await finishedCache.getFixtureDetails('7007', 'test-key');
  await new Promise(resolve => setTimeout(resolve, 40));

  const finishedFresh =
    await finishedCache.getFreshCachedFixtureDetails('7007');

  assert.deepEqual(finishedFresh, finishedDetails);
  assert.equal(finishedCalls, 1);

  console.log('OK : match FT complet conservé après expiration du TTL.');


  console.log('\nTOUS LES TESTS DU CACHE DES DÉTAILS SONT RÉUSSIS.');
}

main().catch(error => {
  console.error('\nÉCHEC DU TEST :', error);
  process.exitCode = 1;
});
