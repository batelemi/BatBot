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
    request === './firebase-push' &&
    parent?.filename.endsWith('/premium-daily-publications.js')
  ) {
    return {
      sendPushNotificationDetailed: (...args) => firebaseBehavior(...args)
    };
  }

  return originalLoad.apply(this, arguments);
};

const premium = require('./premium-daily-publications.js');
Module._load = originalLoad;

class FakePool {
  constructor() {
    this.events = [
      {
        id: 1,
        title: 'Pronostic Premium',
        body: 'Notification Premium de test',
        url: 'https://www.batbot.pro/'
      }
    ];

    this.tokens = [
      { id: 101, token: 'FAKE_FREE_TOKEN', active: true, disabled: false },
      { id: 102, token: 'FAKE_PREMIUM_TOKEN', active: true, disabled: false },
      { id: 103, token: 'FAKE_DISABLED_TOKEN', active: true, disabled: true }
    ];

    this.deliveries = [];
    this.sentEvents = new Set();
    this.hadTokens = new Set();
  }

  async query() {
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
          const event = pool.events.find(e => {
            if (pool.sentEvents.has(e.id)) return false;

            return pool.tokens.some(t => {
              if (!t.active || t.disabled) return false;

              const d = pool.deliveries.find(
                item => item.eventId === e.id && item.tokenId === t.id
              );

              return !d || (
                !d.sentAt &&
                !d.failedAt &&
                d.attempts < 10 &&
                (!d.nextAttemptAt || d.nextAttemptAt <= Date.now())
              );
            });
          });

          return { rows: event ? [event] : [] };
        }

        if (sql.includes('SELECT t.id') &&
            sql.includes('FROM batbot_push_tokens')) {
          return {
            rows: pool.tokens
              .filter(t => t.active && !t.disabled)
              .map(t => ({ id: t.id }))
          };
        }

        if (sql.includes('INSERT INTO batbot_premium_push_deliveries')) {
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

        if (sql.includes('UPDATE batbot_premium_push_deliveries')) {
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

        if (sql.includes('UPDATE batbot_premium_push_outbox o')) {
          const activeTokens = pool.tokens.filter(
            t => t.active && !t.disabled
          );

          const allSent = activeTokens.length > 0 &&
            activeTokens.every(t => pool.deliveries.some(
              d => d.tokenId === t.id && d.sentAt
            ));

          if (pool.hadTokens.has(params[0]) && allSent) {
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

async function initialize(pool) {
  await premium.initializePremiumDailyPublications(pool);
}

async function main() {
  await runTest('diffusion aux comptes gratuits et Premium', async () => {
    const pool = new FakePool();
    const sentTokens = [];

    firebaseBehavior = async token => {
      sentTokens.push(token);
      return { success: true, invalidToken: false, error: null };
    };

    await initialize(pool);
    await premium.processPremiumPushOutbox();

    assert.deepEqual(
      sentTokens.sort(),
      ['FAKE_FREE_TOKEN', 'FAKE_PREMIUM_TOKEN'].sort()
    );
    assert.equal(sentTokens.includes('FAKE_DISABLED_TOKEN'), false);
    assert.equal(pool.deliveries.length, 2);
    assert.equal(pool.deliveries.every(d => d.sentAt), true);
    assert.equal(pool.sentEvents.has(1), true);
  });

  await runTest('jeton Firebase invalide', async () => {
    const pool = new FakePool();
    firebaseBehavior = async () => ({
      success: false,
      invalidToken: true,
      error: 'messaging/registration-token-not-registered'
    });

    await initialize(pool);
    await premium.processPremiumPushOutbox();

    const invalidDelivery = pool.deliveries.find(d => d.tokenId === 101);
    const invalidToken = pool.tokens.find(t => t.id === 101);

    assert.equal(invalidDelivery.failedAt, true);
    assert.equal(invalidToken.active, false);
    assert.equal(pool.sentEvents.has(1), false);
  });

  await runTest('échec temporaire et nouvelle tentative programmée', async () => {
    const pool = new FakePool();
    firebaseBehavior = async () => ({
      success: false,
      invalidToken: false,
      error: 'TEST_TEMPORAIRE'
    });

    await initialize(pool);
    await premium.processPremiumPushOutbox();

    assert.equal(pool.deliveries.length, 2);
    assert.ok(pool.deliveries.every(d => d.attempts === 1));
    assert.ok(pool.deliveries.every(d => !d.failedAt));
    assert.ok(pool.deliveries.every(d => d.nextAttemptAt > Date.now()));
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

    await initialize(pool);
    await premium.processPremiumPushOutbox();

    const delivery = pool.deliveries.find(d => d.tokenId === 101);

    assert.equal(delivery.attempts, 10);
    assert.equal(delivery.failedAt, true);
    assert.equal(delivery.nextAttemptAt, null);
  });

  console.log('\nTOUS LES TESTS SIMULÉS DU MOTEUR PREMIUM SONT RÉUSSIS.');
}

main().catch(error => {
  console.error('\nÉCHEC DU TEST :', error);
  process.exitCode = 1;
});
