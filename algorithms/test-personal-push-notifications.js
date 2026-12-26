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
    parent?.filename.endsWith('/personal-push-notifications.js')
  ) {
    return {
      sendPushNotificationDetailed: (...args) => firebaseBehavior(...args)
    };
  }

  return originalLoad.apply(this, arguments);
};

const personalPush = require('./personal-push-notifications.js');

Module._load = originalLoad;

class FakePool {
  constructor() {
    this.event = {
      id: 1,
      user_id: 10,
      event_key: 'test:personal:1',
      title: 'Test BATBOT',
      body: 'Notification de test',
      url: 'https://www.batbot.pro/'
    };

    this.tokens = [
      { id: 101, token: 'FAKE_TOKEN_101', active: true }
    ];

    this.deliveries = [];
    this.outboxSent = false;
    this.hadTokens = false;
  }

  async query(sql) {
    if (sql.includes('INSERT INTO batbot_personal_push_outbox')) {
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  }

  async connect() {
    return {
      query: async (sql, params = []) => {
        if (sql.includes('pg_try_advisory_lock')) {
          return { rows: [{ locked: true }] };
        }

        if (sql.includes('pg_advisory_unlock')) {
          return { rows: [{ pg_advisory_unlock: true }] };
        }

        if (sql.includes('SELECT o.id, o.user_id')) {
          const active = this.tokens.filter(t => t.active);

          const blocked = this.deliveries.some(d =>
            d.sentAt || d.failedAt || d.attempts >= 10 ||
            (d.nextAttemptAt && d.nextAttemptAt > Date.now())
          );

          return {
            rows: !this.outboxSent && active.length && !blocked
              ? [this.event]
              : []
          };
        }

        if (sql.includes('SELECT t.id') && sql.includes('FROM batbot_push_tokens')) {
          return {
            rows: this.tokens
              .filter(t => t.active)
              .map(t => ({ id: t.id }))
          };
        }

        if (sql.includes('INSERT INTO batbot_personal_push_deliveries')) {
          const [outboxId, tokenId] = params;

          if (!this.deliveries.some(d => d.tokenId === tokenId)) {
            this.deliveries.push({
              id: this.deliveries.length + 1,
              outboxId,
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
          this.hadTokens = true;
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('SELECT d.id, d.push_token_id')) {
          return {
            rows: this.deliveries
              .filter(d => {
                const token = this.tokens.find(t => t.id === d.tokenId);
                return token?.active &&
                  !d.sentAt &&
                  !d.failedAt &&
                  d.attempts < 10 &&
                  (!d.nextAttemptAt || d.nextAttemptAt <= Date.now());
              })
              .map(d => ({
                id: d.id,
                push_token_id: d.tokenId,
                attempts: d.attempts,
                token: this.tokens.find(t => t.id === d.tokenId).token
              }))
          };
        }

        if (sql.includes('UPDATE batbot_personal_push_deliveries')) {
          const delivery = this.deliveries.find(d => d.id === params[0]);
          if (!delivery) return { rows: [], rowCount: 0 };

          delivery.attempts++;

          if (sql.includes('SET attempts = attempts + 1,') &&
              sql.includes('failed_at = NOW()')) {
            delivery.failedAt = true;
            delivery.lastError = params[1];

            const token = this.tokens.find(t => t.id === delivery.tokenId);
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
          const token = this.tokens.find(t => t.id === params[0]);
          if (token) token.active = false;
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('UPDATE batbot_personal_push_outbox o')) {
          const active = this.tokens.filter(t => t.active);
          const allSent = active.length > 0 &&
            active.every(t => this.deliveries.some(
              d => d.tokenId === t.id && d.sentAt
            ));

          if (this.hadTokens && allSent) this.outboxSent = true;

          return { rows: [], rowCount: this.outboxSent ? 1 : 0 };
        }

        return { rows: [], rowCount: 0 };
      },

      release() {
        this.released = true;
      }
    };
  }
}

async function runTest(name, test) {
  await test();
  console.log(`OK : ${name}`);
}

async function initialize(pool) {
  await personalPush.initializePersonalPushNotifications(pool);
}

async function main() {
  await runTest('livraison réussie', async () => {
    const pool = new FakePool();
    firebaseBehavior = async () => ({
      success: true,
      invalidToken: false,
      error: null
    });

    await initialize(pool);
    await personalPush.processPersonalPushOutbox();

    assert.equal(pool.deliveries[0].attempts, 1);
    assert.equal(pool.deliveries[0].sentAt, true);
    assert.equal(pool.outboxSent, true);
  });

  await runTest('jeton Firebase invalide', async () => {
    const pool = new FakePool();
    firebaseBehavior = async () => ({
      success: false,
      invalidToken: true,
      error: 'messaging/registration-token-not-registered'
    });

    await initialize(pool);
    await personalPush.processPersonalPushOutbox();

    assert.equal(pool.deliveries[0].failedAt, true);
    assert.equal(pool.tokens[0].active, false);
    assert.equal(pool.outboxSent, false);
  });

  await runTest('échec temporaire et nouvelle tentative programmée', async () => {
    const pool = new FakePool();
    firebaseBehavior = async () => ({
      success: false,
      invalidToken: false,
      error: 'TEST_TEMPORAIRE'
    });

    await initialize(pool);
    await personalPush.processPersonalPushOutbox();

    assert.equal(pool.deliveries[0].attempts, 1);
    assert.equal(pool.deliveries[0].failedAt, false);
    assert.ok(pool.deliveries[0].nextAttemptAt > Date.now());
    assert.equal(pool.outboxSent, false);
  });

  await runTest('limite de dix tentatives', async () => {
    const pool = new FakePool();
    pool.deliveries.push({
      id: 1,
      outboxId: 1,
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
    await personalPush.processPersonalPushOutbox();

    assert.equal(pool.deliveries[0].attempts, 10);
    assert.equal(pool.deliveries[0].failedAt, true);
    assert.equal(pool.deliveries[0].nextAttemptAt, null);
  });

  console.log('\nTOUS LES TESTS SIMULÉS DU MOTEUR PERSONNEL SONT RÉUSSIS.');
}

main().catch(error => {
  console.error('\nÉCHEC DU TEST :', error);
  process.exitCode = 1;
});
