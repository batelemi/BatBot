'use strict';

const {
  sendPushNotificationDetailed
} = require('../firebase-push');

const OUTBOX = 'batbot_basketball_push_outbox';
const DELIVERIES = 'batbot_basketball_push_deliveries';
const LOCK_ID = 728451908;
const MAX_ATTEMPTS = 10;

async function initializeBasketballPushNotifications(pool) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('Connexion PostgreSQL invalide pour les notifications Basketball.');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${OUTBOX} (
      id BIGSERIAL PRIMARY KEY,
      event_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ,
      had_tokens BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${DELIVERIES} (
      id BIGSERIAL PRIMARY KEY,
      outbox_id BIGINT NOT NULL
        REFERENCES ${OUTBOX}(id) ON DELETE CASCADE,
      push_token_id BIGINT NOT NULL
        REFERENCES batbot_push_tokens(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      failed_at TIMESTAMPTZ,
      next_attempt_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (outbox_id, push_token_id)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_batbot_basketball_push_pending
    ON ${OUTBOX} (id)
    WHERE sent_at IS NULL
  `);

  console.log('BATBOT Basketball : stockage des notifications Push initialisé.');
}

async function enqueueBasketballWinningPick(client, publicationDate, pick) {
  const gameId = String(pick.gameId || '').trim();
  const market = String(pick.prediction?.market || 'UNKNOWN').trim();
  const outcome = String(pick.prediction?.outcome || 'UNKNOWN').trim();

  if (!gameId) {
    throw new Error('Identifiant du match absent pour la notification Basketball.');
  }

  const home = String(pick.home?.name || 'Équipe domicile');
  const away = String(pick.away?.name || 'Équipe extérieure');
  const score = pick.result?.homeScore !== undefined &&
    pick.result?.awayScore !== undefined
    ? ` Score final : ${pick.result.homeScore}-${pick.result.awayScore}.`
    : '';

  const eventKey = [
    publicationDate,
    gameId,
    market,
    outcome
  ].join(':');

  await client.query(`
    INSERT INTO ${OUTBOX} (event_key, title, body, url)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (event_key) DO NOTHING
  `, [
    eventKey,
    '🏀 PRONOSTIC BASKETBALL VALIDÉ !',
    `Félicitations ! Le pronostic ${home} – ${away} est validé.${score} BATBOT PRO vous remercie pour votre confiance !`,
    'https://www.batbot.pro/'
  ]);
}

async function processBasketballPushOutbox(pool) {
  if (!pool || typeof pool.connect !== 'function') return;

  const client = await pool.connect();
  let locked = false;

  try {
    const lock = await client.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [LOCK_ID]
    );

    locked = lock.rows?.[0]?.locked === true;
    if (!locked) return;

    const events = await client.query(`
      SELECT o.id, o.title, o.body, o.url
      FROM ${OUTBOX} o
      WHERE o.sent_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM batbot_push_tokens t
          JOIN users u ON u.id = t.user_id
          WHERE t.invalidated_at IS NULL
            AND COALESCE(u.disabled, FALSE) = FALSE
        )
      ORDER BY o.id
      LIMIT 50
    `);

    for (const event of events.rows) {
      const tokens = await client.query(`
        SELECT t.id
        FROM batbot_push_tokens t
        JOIN users u ON u.id = t.user_id
        WHERE t.invalidated_at IS NULL
          AND COALESCE(u.disabled, FALSE) = FALSE
      `);

      if (!tokens.rows.length) continue;

      for (const device of tokens.rows) {
        await client.query(`
          INSERT INTO ${DELIVERIES} (outbox_id, push_token_id)
          VALUES ($1, $2)
          ON CONFLICT (outbox_id, push_token_id) DO NOTHING
        `, [event.id, device.id]);
      }

      await client.query(`
        UPDATE ${OUTBOX}
        SET had_tokens = TRUE
        WHERE id = $1
      `, [event.id]);

      const pending = await client.query(`
        SELECT d.id, d.push_token_id, d.attempts, t.token
        FROM ${DELIVERIES} d
        JOIN batbot_push_tokens t ON t.id = d.push_token_id
        JOIN users u ON u.id = t.user_id
        WHERE d.outbox_id = $1
          AND t.invalidated_at IS NULL
          AND COALESCE(u.disabled, FALSE) = FALSE
          AND d.sent_at IS NULL
          AND d.failed_at IS NULL
          AND d.attempts < ${MAX_ATTEMPTS}
          AND (
            d.next_attempt_at IS NULL
            OR d.next_attempt_at <= NOW()
          )
        ORDER BY d.id
      `, [event.id]);

      for (const delivery of pending.rows) {
        try {
          const result = await sendPushNotificationDetailed(
            delivery.token,
            event.title,
            event.body,
            event.url
          );

          if (result.invalidToken) {
            await client.query(`
              UPDATE ${DELIVERIES}
              SET attempts = attempts + 1,
                  failed_at = NOW(),
                  next_attempt_at = NULL,
                  last_error = $2
              WHERE id = $1
            `, [
              delivery.id,
              String(result.error || 'Jeton Firebase invalide').slice(0, 500)
            ]);

            await client.query(`
              UPDATE batbot_push_tokens
              SET invalidated_at = NOW(),
                  updated_at = NOW()
              WHERE id = $1
            `, [delivery.push_token_id]);

            continue;
          }

          if (result.success) {
            await client.query(`
              UPDATE ${DELIVERIES}
              SET attempts = attempts + 1,
                  sent_at = NOW(),
                  failed_at = NULL,
                  next_attempt_at = NULL,
                  last_error = NULL
              WHERE id = $1
            `, [delivery.id]);
          } else {
            await recordDeliveryFailure(
              client,
              delivery.id,
              result.error || 'Échec Firebase'
            );
          }
        } catch (error) {
          await recordDeliveryFailure(
            client,
            delivery.id,
            error.message || error
          );
        }
      }

      await client.query(`
        UPDATE ${OUTBOX} o
        SET sent_at = NOW()
        WHERE o.id = $1
          AND o.had_tokens = TRUE
          AND NOT EXISTS (
            SELECT 1
            FROM batbot_push_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.invalidated_at IS NULL
              AND COALESCE(u.disabled, FALSE) = FALSE
              AND NOT EXISTS (
                SELECT 1
                FROM ${DELIVERIES} d
                WHERE d.outbox_id = o.id
                  AND d.push_token_id = t.id
                  AND (
                    d.sent_at IS NOT NULL
                    OR d.failed_at IS NOT NULL
                    OR d.attempts >= ${MAX_ATTEMPTS}
                  )
              )
          )
      `, [event.id]);
    }
  } catch (error) {
    console.error('[BASKETBALL PUSH] Erreur de traitement :', error.message);
  } finally {
    if (locked) {
      try {
        await client.query(
          'SELECT pg_advisory_unlock($1)',
          [LOCK_ID]
        );
      } catch (_) {}
    }

    client.release();
  }
}

async function recordDeliveryFailure(client, deliveryId, error) {
  await client.query(`
    UPDATE ${DELIVERIES}
    SET attempts = attempts + 1,
        failed_at = CASE
          WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN NOW()
          ELSE NULL
        END,
        next_attempt_at = CASE
          WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN NULL
          ELSE NOW() + LEAST(60, (attempts + 1) * 5) * INTERVAL '1 minute'
        END,
        last_error = $2
    WHERE id = $1
  `, [
    deliveryId,
    String(error || 'Échec Firebase').slice(0, 500)
  ]);
}

module.exports = {
  initializeBasketballPushNotifications,
  enqueueBasketballWinningPick,
  processBasketballPushOutbox,
  LOCK_ID,
  OUTBOX,
  DELIVERIES
};
