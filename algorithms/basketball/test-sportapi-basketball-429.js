'use strict';

const assert = require('node:assert/strict');
const { createBasketballService } = require('./sportapi-basketball-service');

async function main() {
  const previousKey = process.env.SPORTAPI_KEY;
  process.env.SPORTAPI_KEY = 'test-key';

  let fetchCalls = 0;
  let quotaCalls = 0;

  const service = createBasketballService({
    reserveCall: async () => {
      quotaCalls++;
    },
    fetchImpl: async () => {
      fetchCalls++;
      return {
        ok: false,
        status: 429,
        headers: {
          get: name => name.toLowerCase() === 'retry-after' ? '5' : null
        },
        text: async () => '{"scope":"day","message":"Rate limit reached"}'
      };
    }
  });

  try {
    await assert.rejects(
      () => service.fetchGameStats(123),
      error => {
        assert.equal(error.status, 429);
        assert.equal(error.retryAfterMs, 5000);
        return true;
      }
    );

    assert.equal(fetchCalls, 1);
    assert.equal(quotaCalls, 1);

    await assert.rejects(
      () => service.fetchGameStats(124),
      error => {
        assert.equal(error.status, 429);
        assert.ok(error.retryAfterMs > 0);
        return true;
      }
    );

    assert.equal(fetchCalls, 1, 'Un deuxième appel fournisseur ne doit pas être effectué.');
    assert.equal(quotaCalls, 1, 'Le quota ne doit pas être réservé pendant le blocage.');

    console.log('OK : HTTP 429 détecté.');
    console.log('OK : délai Retry-After de 5 secondes respecté.');
    console.log('OK : deuxième requête bloquée.');
    console.log('OK : aucune réservation de quota supplémentaire.');
    console.log('TOUS LES TESTS DE PROTECTION HTTP 429 SONT RÉUSSIS.');
  } finally {
    if (previousKey === undefined) {
      delete process.env.SPORTAPI_KEY;
    } else {
      process.env.SPORTAPI_KEY = previousKey;
    }
  }
}

main().catch(error => {
  console.error('ÉCHEC DU TEST HTTP 429 :', error);
  process.exitCode = 1;
});
