'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');

let firebaseBehavior = async () => ({
  success: true,
  invalidToken: false,
  error: null
});

const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
  if (
    request === '../firebase-push' &&
    parent?.filename.endsWith('/basketball-push-notifications.js')
  ) {
    return {
      sendPushNotificationDetailed: (...args) => firebaseBehavior(...args)
    };
  }

  return originalLoad.apply(this, arguments);
};

const basketballPush = require('./basketball-push-notifications.js');
Module._load = originalLoad;

class FakePool {
  constructor() {
    this.events = [{
      id: 1,
      title: '🏀 PRONOSTIC BASKETBALL VALIDÉ !',
      body: 'Notification Basketball de test',
      url: 'https://www.batbot.pro/'
    }];

    this.tokens = [
      { id: 101, token: 'FAKE_TOKEN_101', active: true, disabled: false },
      { id: 102, token: 'FAKE_TOKEN_102', active: true, disabled: false },
      { id: 103, token: 'FAKE_TOKEN_103', active: true, disabled: true }
    ];

    this.deliveries = [];
    this.sentEvents = new Set();
    this.hadTokens = new Set();
    this.eventInsertions = [];
    this.released = false;
  }

  async query(sql, params = []) {
    if (sql.includes('INSERT INTO batbot_basketball_push_outbox')) {
      this.eventInsertions.push(params);
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  }

  async connect() {
    const pool = this;

    return {
      async query(sql, params = []) {
        if (sql.includes('pg_try_advisory_lock')) {
          return { rows: [{ locked: true }] };
        }

        if (sql.includes('pg_advisory_unlock')) {
          return { rows: [{ pg_advisory_unlock: true }] };
        }

        if (sql.includes('SELECT o.id, o.title')) {
          const event = pool.events.find(e => !pool.sentEvents.has(e.id));
          return { rows: event ? [event] : [] };
        }

        if (
          sql.includes('SELECT t.id') &&
          sql.includes('FROM batbot_push_tokens')
        ) {
          return {
            rows: pool.tokens
              .filter(t => t.active && !t.disabled)
              .map(t => ({ id: t.id }))
          };
        }

        if (sql.includes('INSERT INTO batbot_basketball_push_deliveries')) {
          const [eventId, tokenId] = params;

          if (!pool.deliveries.some(
            d => d.eventId === eventId && d.tokenId === tokenId
          )) {
            pool.deliveries.push({
              id: pool.deliveries.length + 1,
              eventId,
              tokenId,
              attempts: 0,
              sentAt: false,
              failedAt: false,
              nextAttemptAt: null,
              lastError: null
            });
          }

          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('SET had_tokens = TRUE')) {
          pool.hadTokens.add(params[0]);
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('SELECT d.id, d.push_token_id')) {
          return {
            rows: pool.deliveries
              .filter(d => {
                const token = pool.tokens.find(t => t.id === d.tokenId);

                return token?.active &&
                  !token.disabled &&
                  !d.sentAt &&
                  !d.failedAt &&
                  d.attempts < 10 &&
                  (!d.nextAttemptAt || d.nextAttemptAt <= Date.now());
              })
              .map(d => ({
                id: d.id,
                push_token_id: d.tokenId,
                attempts: d.attempts,
                token: pool.tokens.find(t => t.id === d.tokenId).token
              }))
          };
        }

        if (sql.includes('UPDATE batbot_basketball_push_deliveries')) {
          const delivery = pool.deliveries.find(d => d.id === params[0]);
          if (!delivery) return { rows: [], rowCount: 0 };

          delivery.attempts++;

          if (sql.includes('failed_at = NOW()')) {
            delivery.failedAt = true;
            delivery.nextAttemptAt = null;
            delivery.lastError = params[1];

            const token = pool.tokens.find(t => t.id === delivery.tokenId);
            if (token) token.active = false;
          } else if (sql.includes('sent_at = NOW()')) {
            delivery.sentAt = true;
            delivery.failedAt = false;
            delivery.nextAttemptAt = null;
            delivery.lastError = null;
          } else {
            delivery.failedAt = delivery.attempts >= 10;
            delivery.nextAttemptAt = delivery.attempts >= 10
              ? null
              : Date.now() + Math.min(60, delivery.attempts * 5) * 60000;
            delivery.lastError = params[1];
          }

          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('UPDATE batbot_push_tokens')) {
          const token = pool.tokens.find(t => t.id === params[0]);
          if (token) token.active = false;
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('UPDATE batbot_basketball_push_outbox o')) {
          const activeTokens = pool.tokens.filter(
            t => t.active && !t.disabled
          );

          const allTerminal = activeTokens.every(token =>
            pool.deliveries.some(d =>
              d.eventId === params[0] &&
              d.tokenId === token.id &&
              (d.sentAt || d.failedAt || d.attempts >= 10)
            )
          );

          if (pool.hadTokens.has(params[0]) && allTerminal) {
            pool.sentEvents.add(params[0]);
          }

          return {
            rows: [],
            rowCount: pool.sentEvents.has(params[0]) ? 1 : 0
          };
        }

        return { rows: [], rowCount: 0 };
      },

      release() {
        pool.released = true;
      }
    };
  }
}

async function runTest(name, test) {
  await test();
  console.log(`OK : ${name}`);
}

async function main() {
  await runTest('livraison réussie aux comptes actifs', async () => {
    const pool = new FakePool();
    const sentTokens = [];

    firebaseBehavior = async token => {
      sentTokens.push(token);
      return { success: true, invalidToken: false, error: null };
    };

    await basketballPush.processBasketballPushOutbox(pool);

    assert.deepEqual(
      sentTokens.sort(),
      ['FAKE_TOKEN_101', 'FAKE_TOKEN_102'].sort()
    );
    assert.equal(sentTokens.includes('FAKE_TOKEN_103'), false);
    assert.equal(pool.deliveries.length, 2);
    assert.ok(pool.deliveries.every(d => d.sentAt));
    assert.equal(pool.sentEvents.has(1), true);
    assert.equal(pool.released, true);
  });

  await runTest('jeton Firebase invalide désactivé', async () => {
    const pool = new FakePool();

    firebaseBehavior = async token => {
      if (token === 'FAKE_TOKEN_101') {
        return {
          success: false,
          invalidToken: true,
          error: 'messaging/registration-token-not-registered'
        };
      }

      return { success: true, invalidToken: false, error: null };
    };

    await basketballPush.processBasketballPushOutbox(pool);

    const invalidDelivery = pool.deliveries.find(d => d.tokenId === 101);
    const invalidToken = pool.tokens.find(t => t.id === 101);

    assert.equal(invalidDelivery.failedAt, true);
    assert.equal(invalidToken.active, false);
    assert.equal(pool.deliveries.find(d => d.tokenId === 102).sentAt, true);
    assert.equal(pool.sentEvents.has(1), true);
  });

  await runTest('échec temporaire et nouvelle tentative programmée', async () => {
    const pool = new FakePool();

    firebaseBehavior = async () => ({
      success: false,
      invalidToken: false,
      error: 'TEST_TEMPORAIRE'
    });

    await basketballPush.processBasketballPushOutbox(pool);

    assert.equal(pool.deliveries.length, 2);
    assert.ok(pool.deliveries.every(d => d.attempts === 1));
    assert.ok(pool.deliveries.every(d => !d.failedAt));
    assert.ok(pool.deliveries.every(d => d.nextAttemptAt > Date.now()));
    assert.equal(pool.sentEvents.has(1), false);
  });

  await runTest('aucun renvoi pendant le délai de reprise', async () => {
    const pool = new FakePool();

    pool.deliveries.push({
      id: 1,
      eventId: 1,
      tokenId: 101,
      attempts: 1,
      sentAt: false,
      failedAt: false,
      nextAttemptAt: Date.now() + 600000,
      lastError: 'TEST_TEMPORAIRE'
    });

    const sentTokens = [];

    firebaseBehavior = async token => {
      sentTokens.push(token);
      return { success: true, invalidToken: false, error: null };
    };

    await basketballPush.processBasketballPushOutbox(pool);

    assert.equal(sentTokens.includes('FAKE_TOKEN_101'), false);
    assert.equal(sentTokens.includes('FAKE_TOKEN_102'), true);
    assert.equal(pool.deliveries.find(d => d.tokenId === 101).attempts, 1);
    assert.equal(pool.sentEvents.has(1), false);
  });

  await runTest('limite de dix tentatives', async () => {
    const pool = new FakePool();

    pool.deliveries.push({
      id: 1,
      eventId: 1,
      tokenId: 101,
      attempts: 9,
      sentAt: false,
      failedAt: false,
      nextAttemptAt: null,
      lastError: null
    });

    firebaseBehavior = async () => ({
      success: false,
      invalidToken: false,
      error: 'TEST_ECHEC'
    });

    await basketballPush.processBasketballPushOutbox(pool);

    const delivery = pool.deliveries.find(d => d.tokenId === 101);

    assert.equal(delivery.attempts, 10);
    assert.equal(delivery.failedAt, true);
    assert.equal(delivery.nextAttemptAt, null);
  });

  await runTest('clé de déduplication à la mise en file', async () => {
    const pool = new FakePool();
    const pick = {
      gameId: 'basket-123',
      home: { name: 'Equipe A' },
      away: { name: 'Equipe B' },
      prediction: { market: 'MONEYLINE', outcome: 'HOME' },
      result: { homeScore: 90, awayScore: 80 }
    };

    await basketballPush.enqueueBasketballWinningPick(
      pool,
      '2026-12-31',
      pick
    );

    assert.equal(pool.eventInsertions.length, 1);
    assert.equal(pool.eventInsertions[0][0], '2026-12-31:basket-123:MONEYLINE:HOME');
    assert.match(pool.eventInsertions[0][1], /BASKETBALL VALIDÉ/);
    assert.match(pool.eventInsertions[0][2], /Equipe A/);
    assert.match(pool.eventInsertions[0][2], /90-80/);
  });

  console.log('\nTOUS LES TESTS SIMULÉS DU PUSH BASKETBALL SONT RÉUSSIS.');
}

main().catch(error => {
  console.error('\nÉCHEC DU TEST :', error);
  process.exitCode = 1;
});
