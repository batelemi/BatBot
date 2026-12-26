'use strict';

const { sendPushNotificationDetailed } = require('./firebase-push');
let databasePool = null;
let scheduler = null;

const PUSH_URL = 'https://www.batbot.pro/';

async function initializePersonalPushNotifications(pool) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('Connexion PostgreSQL invalide pour les notifications personnelles.');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS batbot_personal_push_outbox (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '${PUSH_URL}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS batbot_personal_push_deliveries (
      id BIGSERIAL PRIMARY KEY,
      outbox_id BIGINT NOT NULL REFERENCES batbot_personal_push_outbox(id) ON DELETE CASCADE,
      push_token_id BIGINT NOT NULL REFERENCES batbot_push_tokens(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (outbox_id, push_token_id)
    )
  `);
  await pool.query(`
    ALTER TABLE batbot_personal_push_outbox
    ADD COLUMN IF NOT EXISTS had_tokens BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await pool.query(`
    ALTER TABLE batbot_personal_push_deliveries
      ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ
  `);
  await pool.query(`
    UPDATE batbot_personal_push_deliveries
    SET failed_at = COALESCE(failed_at, NOW()),
        next_attempt_at = NULL,
        last_error = COALESCE(last_error, 'Limite historique de 10 tentatives atteinte')
    WHERE sent_at IS NULL
      AND failed_at IS NULL
      AND attempts >= 10
  `);


  await pool.query(`
    UPDATE batbot_personal_push_outbox o
    SET had_tokens = TRUE
    WHERE EXISTS (
      SELECT 1
      FROM batbot_personal_push_deliveries d
      WHERE d.outbox_id = o.id
    )
  `);


  databasePool = pool;
  console.log('BATBOT : notifications personnelles initialisées.');
}

async function enqueuePersonalNotification(userId, eventKey, title, body) {
  if (!databasePool) {
    throw new Error('Notifications personnelles non initialisées.');
  }

  await databasePool.query(`
    INSERT INTO batbot_personal_push_outbox
      (user_id, event_key, title, body, url)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (event_key) DO NOTHING
  `, [
    userId,
    eventKey,
    title,
    body,
    PUSH_URL
  ]);

  // Déclenche immédiatement l'envoi sans bloquer la création de la notification.
  setImmediate(() => {
    processPersonalPushOutbox().catch(error => {
      console.error('[PERSONAL PUSH] Envoi immédiat impossible :', error.message);
    });
  });
}

async function enqueuePersonalNotificationWithClient(client, userId, eventKey, title, body) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('Connexion PostgreSQL transactionnelle invalide.');
  }

  await client.query(`
    INSERT INTO batbot_personal_push_outbox
      (user_id, event_key, title, body, url)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (event_key) DO NOTHING
  `, [userId, eventKey, title, body, PUSH_URL]);
}

async function enqueueWelcomeNotification(userId) {
  if (!databasePool) {
    throw new Error('Notifications personnelles non initialisées.');
  }

  const result = await databasePool.query(
    'SELECT premium_until FROM users WHERE id = $1',
    [userId]
  );

  if (!result.rows.length) return;

  const premiumActive = result.rows[0].premium_until &&
    new Date(result.rows[0].premium_until) > new Date();

  const title = premiumActive
    ? 'Bienvenue sur BATBOT PRO Premium !'
    : 'Bienvenue sur BATBOT PRO !';

  const body = premiumActive
    ? 'Félicitations ! Votre accès Premium est actif. Profitez pleinement de vos publications Premium.'
    : 'Votre compte est prêt ! Découvrez les publications Premium de BATBOT PRO.';

  await enqueuePersonalNotification(
    userId,
    `welcome:${userId}`,
    title,
    body
  );
}

async function enqueuePremiumActivationNotification(userId, premiumUntil) {
  const expiration = new Date(premiumUntil);

  const dateLabel = expiration.toLocaleDateString('fr-FR', {
    timeZone: 'Africa/Abidjan'
  });

  await enqueuePersonalNotification(
    userId,
    `premium-activation:${userId}:${expiration.toISOString()}`,
    'Abonnement Premium activé !',
    `Félicitations ! Votre accès Premium est actif jusqu'au ${dateLabel}. Profitez de vos publications Premium.`
  );
}

async function enqueueExpiredPremiumFreeAccessNotifications() {
  if (!databasePool) return { enqueued: 0 };

  const result = await databasePool.query(`
    WITH eligible AS MATERIALIZED (
      SELECT id, premium_free_access_publication_date
      FROM users
      WHERE premium_free_access_date IS NOT NULL
        AND premium_free_access_publication_date IS NOT NULL
        AND premium_free_access_publication_date <
            (NOW() AT TIME ZONE 'Africa/Abidjan')::date
        AND premium_free_access_expired_enqueued_at IS NULL
        AND COALESCE(disabled, FALSE) = FALSE
        AND (
          premium_until IS NULL
          OR premium_until <= NOW()
        )
      ORDER BY id
      LIMIT 500
      FOR UPDATE SKIP LOCKED
    ),
    queued AS (
      INSERT INTO batbot_personal_push_outbox
        (user_id, event_key, title, body, url)
      SELECT
        id,
        'premium-free-access-expired:' || id || ':' ||
          TO_CHAR(premium_free_access_publication_date, 'YYYY-MM-DD'),
        'Votre accès Premium gratuit est terminé',
        'Votre journée d’accès gratuit aux pronostics Premium est terminée. Abonnez-vous à BATBOT PRO Premium pour continuer à profiter des publications.',
        $1
      FROM eligible
      ON CONFLICT (event_key) DO NOTHING
      RETURNING user_id
    ),
    marked AS (
      UPDATE users u
      SET premium_free_access_expired_enqueued_at = NOW()
      FROM eligible e
      WHERE u.id = e.id
      RETURNING u.id
    )
    SELECT
      (SELECT COUNT(*)::int FROM marked) AS marked_count,
      (SELECT COUNT(*)::int FROM queued) AS enqueued_count
  `, [PUSH_URL]);

  const counts = result.rows[0] || {};

  if (Number(counts.enqueued_count) > 0) {
    console.log(
      `[PERSONAL PUSH] ${counts.enqueued_count} notification(s) d'expiration d'accès Premium gratuit mise(s) en file.`
    );
  }

  return {
    enqueued: Number(counts.enqueued_count) || 0,
    marked: Number(counts.marked_count) || 0
  };
}

async function enqueueExpirationReminders() {
  if (!databasePool) return;

  const result = await databasePool.query(`
    SELECT id, premium_until,
      (premium_until AT TIME ZONE 'Africa/Abidjan')::date
        - (NOW() AT TIME ZONE 'Africa/Abidjan')::date AS days_left
    FROM users
    WHERE COALESCE(disabled, FALSE) = FALSE
      AND premium_until IS NOT NULL
      AND premium_until > NOW()
      AND (
        (premium_until AT TIME ZONE 'Africa/Abidjan')::date
        - (NOW() AT TIME ZONE 'Africa/Abidjan')::date
      ) IN (3, 1, 0)
      AND (NOW() AT TIME ZONE 'Africa/Abidjan')::time >= TIME '09:00'
  `);

  for (const user of result.rows) {
    const days = Number(user.days_left);
    const expiration = new Date(user.premium_until).toISOString();

    const body = days === 3
      ? 'Votre abonnement Premium expire dans 3 jours. Pensez à le renouveler pour conserver vos avantages.'
      : days === 1
        ? 'Attention ! Votre abonnement Premium expire demain. Renouvelez-le pour continuer à profiter de vos avantages.'
        : 'Votre abonnement Premium expire aujourd’hui. Renouvelez-le pour conserver vos avantages.';

    await enqueuePersonalNotification(
      user.id,
      `premium-expiration:${user.id}:${expiration}:J-${days}`,
      'Rappel de votre abonnement Premium',
      body
    );
  }
}

async function processPersonalPushOutbox() {
  if (!databasePool) return;

  const client = await databasePool.connect();
  let locked = false;

  try {
    const lock = await client.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [728451906]
    );

    locked = lock.rows[0]?.locked === true;
    if (!locked) return;

    const events = await client.query(`
      SELECT o.id, o.user_id, o.event_key, o.title, o.body, o.url
      FROM batbot_personal_push_outbox o
      WHERE o.sent_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM batbot_push_tokens t
          JOIN users u ON u.id = t.user_id
          WHERE t.user_id = o.user_id
            AND t.invalidated_at IS NULL
            AND COALESCE(u.disabled, FALSE) = FALSE
            AND NOT EXISTS (
              SELECT 1
              FROM batbot_personal_push_deliveries d
              WHERE d.outbox_id = o.id
                AND d.push_token_id = t.id
                AND (
                  d.sent_at IS NOT NULL
                  OR d.failed_at IS NOT NULL
                  OR d.attempts >= 10
                  OR (
                    d.next_attempt_at IS NOT NULL
                    AND d.next_attempt_at > NOW()
                  )
                )
            )
        )
      ORDER BY o.id
      LIMIT 50
    `);

    for (const event of events.rows) {
      if (String(event.event_key || '').startsWith('premium-free-access-expired:')) {
        const subscription = await client.query(
          'SELECT premium_until > NOW() AS premium_active FROM users WHERE id = $1',
          [event.user_id]
        );

        if (subscription.rows[0]?.premium_active === true) {
          await client.query(
            'UPDATE batbot_personal_push_outbox SET sent_at = NOW() WHERE id = $1 AND sent_at IS NULL',
            [event.id]
          );
          console.log(
            '[PERSONAL PUSH] Notification d’expiration ignorée : abonnement renouvelé, utilisateur',
            event.user_id
          );
          continue;
        }
      }

      const tokens = await client.query(`
        SELECT t.id
        FROM batbot_push_tokens t
        JOIN users u ON u.id = t.user_id
        WHERE t.user_id = $1
          AND t.invalidated_at IS NULL
          AND COALESCE(u.disabled, FALSE) = FALSE
      `, [event.user_id]);

      if (!tokens.rows.length) continue;

      for (const token of tokens.rows) {
        await client.query(`
          INSERT INTO batbot_personal_push_deliveries
            (outbox_id, push_token_id)
          VALUES ($1, $2)
          ON CONFLICT (outbox_id, push_token_id) DO NOTHING
        `, [event.id, token.id]);
      }

      await client.query(`
        UPDATE batbot_personal_push_outbox
        SET had_tokens = TRUE
        WHERE id = $1
      `, [event.id]);

      const pending = await client.query(`
        SELECT d.id, d.push_token_id, d.attempts, t.token
        FROM batbot_personal_push_deliveries d
        JOIN batbot_push_tokens t ON t.id = d.push_token_id
        JOIN users u ON u.id = t.user_id
        WHERE d.outbox_id = $1
          AND t.invalidated_at IS NULL
          AND COALESCE(u.disabled, FALSE) = FALSE
          AND d.sent_at IS NULL
          AND d.failed_at IS NULL
          AND d.attempts < 10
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
              UPDATE batbot_personal_push_deliveries
              SET attempts = attempts + 1,
                  failed_at = NOW(),
                  next_attempt_at = NULL,
                  last_error = $2
              WHERE id = $1
            `, [delivery.id, String(result.error || 'Jeton Firebase invalide').slice(0, 500)]);

            await client.query(`
              UPDATE batbot_push_tokens
              SET invalidated_at = NOW(),
                  updated_at = NOW()
              WHERE id = $1
            `, [delivery.push_token_id]);

            console.log('[PERSONAL PUSH] Jeton invalide désactivé, historique conservé.');
            continue;
          }

          if (result.success) {
            await client.query(`
              UPDATE batbot_personal_push_deliveries
              SET attempts = attempts + 1,
                  sent_at = NOW(),
                  failed_at = NULL,
                  next_attempt_at = NULL,
                  last_error = NULL
              WHERE id = $1
            `, [delivery.id]);
          } else {
            await client.query(`
              UPDATE batbot_personal_push_deliveries
              SET attempts = attempts + 1,
                  failed_at = CASE WHEN attempts + 1 >= 10 THEN NOW() ELSE NULL END,
                  next_attempt_at = CASE
                    WHEN attempts + 1 >= 10 THEN NULL
                    ELSE NOW() + LEAST(60, (attempts + 1) * 5) * INTERVAL '1 minute'
                  END,
                  last_error = $2
              WHERE id = $1
            `, [delivery.id, String(result.error || 'Échec Firebase').slice(0, 500)]);
          }
        } catch (error) {
          await client.query(`
            UPDATE batbot_personal_push_deliveries
            SET attempts = attempts + 1,
                failed_at = CASE WHEN attempts + 1 >= 10 THEN NOW() ELSE NULL END,
                next_attempt_at = CASE
                  WHEN attempts + 1 >= 10 THEN NULL
                  ELSE NOW() + LEAST(60, (attempts + 1) * 5) * INTERVAL '1 minute'
                END,
                last_error = $2
            WHERE id = $1
          `, [
            delivery.id,
            String(error.message || error).slice(0, 500)
          ]);
        }
      }

      await client.query(`
        UPDATE batbot_personal_push_outbox o
        SET sent_at = NOW()
        WHERE o.id = $1
          AND o.had_tokens = TRUE
          AND EXISTS (
            SELECT 1
            FROM batbot_push_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.user_id = o.user_id
              AND t.invalidated_at IS NULL
              AND COALESCE(u.disabled, FALSE) = FALSE
          )
          AND NOT EXISTS (
            SELECT 1
            FROM batbot_push_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.user_id = o.user_id
              AND t.invalidated_at IS NULL
              AND COALESCE(u.disabled, FALSE) = FALSE
              AND NOT EXISTS (
                SELECT 1
                FROM batbot_personal_push_deliveries d
                WHERE d.outbox_id = o.id
                  AND d.push_token_id = t.id
                  AND d.sent_at IS NOT NULL
              )
          )
      `, [event.id]);
    }
  } catch (error) {
    console.error('[PERSONAL PUSH] Erreur :', error.message);
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [728451906]);
      } catch (_) {}
    }
    client.release();
  }
}

function startPersonalPushScheduler() {
  if (scheduler) return;

  scheduler = setInterval(async () => {
    try {
      await enqueueExpiredPremiumFreeAccessNotifications();
      await enqueueExpirationReminders();
      await processPersonalPushOutbox();
    } catch (error) {
      console.error('[PERSONAL PUSH] Programmateur :', error.message);
    }
  }, 60 * 1000);

  scheduler.unref();

  console.log('BATBOT : programmateur des notifications personnelles actif.');
}

module.exports = {
  initializePersonalPushNotifications,
  enqueuePersonalNotification,
  enqueuePersonalNotificationWithClient,
  enqueueWelcomeNotification,
  enqueuePremiumActivationNotification,
  processPersonalPushOutbox,
  startPersonalPushScheduler
};
