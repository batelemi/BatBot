'use strict';

/**
 * Publications quotidiennes Basketball Premium.
 *
 * Module indépendant du système Football :
 * - table PostgreSQL dédiée ;
 * - verrou advisory dédié (728451907) ;
 * - préparation et publication idempotentes par date d'Abidjan ;
 * - une seule meilleure sélection par match ;
 * - aucune publication si le moteur ne retourne pas READY ;
 * - reprise automatique toutes les 30 minutes si aucune publication
 *   admissible n'a pu être préparée.
 *
 * Ce module ne modifie ni les quotas SportAPI ni les tables Football.
 */

const { getAbidjanDate } = require('../free-daily-predictions');

const TABLE = 'batbot_basketball_daily_publications';
const LOCK_ID = 728451907;
const RETRY_INTERVAL_MS = 30 * 60 * 1000;
const TIMEZONE = 'Africa/Abidjan';

function assertPool(pool) {
  if (!pool || typeof pool.query !== 'function' ||
      typeof pool.connect !== 'function') {
    throw new Error('Connexion PostgreSQL invalide pour les publications Basketball.');
  }
}

function validGame(game) {
  return Boolean(
    game &&
    typeof game.id === 'string' &&
    game.id.trim() &&
    game.home && game.home.id && game.home.name &&
    game.away && game.away.id && game.away.name &&
    game.league && game.start &&
    Number.isFinite(Date.parse(game.start))
  );
}

function isUpcomingScheduledGame(game, nowMs = Date.now()) {
  return validGame(game) &&
    game.eligibility?.scheduled === true &&
    Date.parse(game.start) > nowMs;
}

function makePick(game, analysis, publicationDate) {
  if (!analysis || analysis.ok !== true ||
      analysis.status !== 'READY' ||
      !analysis.prediction ||
      typeof analysis.prediction !== 'object') {
    return null;
  }

  const prediction = analysis.prediction;
  const probability = Number(prediction.probability);

  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    return null;
  }

  return {
    gameId: game.id,
    publicationDate,
    start: game.start,
    status: 'PENDING',
    league: {
      id: game.league.id ?? null,
      name: game.league.name
    },
    home: {
      id: game.home.id,
      name: game.home.name,
      logo: game.home.logo ?? null
    },
    away: {
      id: game.away.id,
      name: game.away.name,
      logo: game.away.logo ?? null
    },
    prediction: {
      market: prediction.market ?? null,
      line: prediction.line ?? null,
      selection: prediction.selection ?? null,
      outcome: prediction.outcome ?? null,
      probability,
      confidence: prediction.confidence ?? null
    },
    projection: analysis.projection ?? null,
    probabilities: analysis.probabilities ?? null,
    dataQuality: analysis.dataQuality ?? null,
    createdAt: new Date().toISOString()
  };
}

async function withBasketballPublicationLock(pool, callback) {
  const client = await pool.connect();
  let locked = false;

  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [LOCK_ID]
    );
    locked = result.rows?.[0]?.locked === true;

    if (!locked) {
      return { skipped: true, reason: 'LOCK_BUSY' };
    }

    return await callback(client);
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
      } catch (error) {
        console.error(
          'BATBOT Basketball : libération du verrou impossible :',
          error.message
        );
      }
    }
    client.release();
  }
}

async function initializeBasketballDailyPublications(pool) {
  assertPool(pool);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      publication_date DATE PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'EMPTY'
        CHECK (status IN ('PREPARING', 'EMPTY', 'READY', 'PUBLISHED', 'ERROR')),
      prepared_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
      published_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
      prepared_at TIMESTAMPTZ,
      published_at TIMESTAMPTZ,
      last_attempt_at TIMESTAMPTZ,
      next_retry_at TIMESTAMPTZ,
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_batbot_basketball_daily_retry
    ON ${TABLE} (next_retry_at)
    WHERE status IN ('EMPTY', 'ERROR')
  `);

  console.log('BATBOT Basketball : table des publications quotidiennes initialisée.');
}

async function prepareBasketballDailyPicks(pool, basketballService, targetDate = getAbidjanDate()) {
  assertPool(pool);

  if (!basketballService ||
      typeof basketballService.fetchGamesByDate !== 'function' ||
      typeof basketballService.analyzeGame !== 'function') {
    throw new Error('Service Basketball incomplet pour préparer les publications.');
  }

  return withBasketballPublicationLock(pool, async client => {
    const existing = await client.query(
      `SELECT status, published_picks, next_retry_at
       FROM ${TABLE}
       WHERE publication_date = $1
       FOR UPDATE`,
      [targetDate]
    );

    const current = existing.rows[0];

    if (current?.status === 'PUBLISHED') {
      return {
        date: targetDate,
        status: 'PUBLISHED',
        count: Array.isArray(current.published_picks)
          ? current.published_picks.length : 0,
        skipped: true
      };
    }

    if (
      current &&
      ['EMPTY', 'ERROR'].includes(current.status) &&
      current.next_retry_at &&
      new Date(current.next_retry_at).getTime() > Date.now()
    ) {
      return {
        date: targetDate,
        status: current.status,
        skipped: true,
        retryAt: current.next_retry_at
      };
    }

    await client.query(
      `INSERT INTO ${TABLE} (
         publication_date, status, prepared_picks, published_picks,
         last_attempt_at, updated_at
       )
       VALUES ($1, 'PREPARING', '[]'::jsonb, '[]'::jsonb, NOW(), NOW())
       ON CONFLICT (publication_date) DO UPDATE SET
         status = 'PREPARING',
         last_attempt_at = NOW(),
         updated_at = NOW()`,
      [targetDate]
    );

    try {
      const response = await basketballService.fetchGamesByDate(targetDate, {
        timezone: TIMEZONE
      });

      if (!response || !Array.isArray(response.games)) {
        throw new Error('Réponse des matchs Basketball invalide.');
      }

      const games = response.games.filter(game => isUpcomingScheduledGame(game));
      const picks = [];

      // Analyse séquentielle volontaire : limite les pointes de requêtes API.
      for (const game of games) {
        try {
          const analysis = await basketballService.analyzeGame(game);
          const pick = makePick(game, analysis, targetDate);
          if (pick) picks.push(pick);
        } catch (error) {
          console.error(
            `BATBOT Basketball : analyse ignorée pour le match ${game.id} :`,
            error.message
          );
        }
      }

      await client.query(
        `UPDATE ${TABLE}
         SET status = $2,
             prepared_picks = $3::jsonb,
             prepared_at = NOW(),
             last_attempt_at = NOW(),
             next_retry_at = CASE WHEN $2 = 'EMPTY'
               THEN NOW() + ($4 * INTERVAL '1 millisecond')
               ELSE NULL END,
             retry_count = CASE WHEN $2 = 'EMPTY'
               THEN retry_count + 1 ELSE retry_count END,
             last_error = NULL,
             updated_at = NOW()
         WHERE publication_date = $1`,
        [
          targetDate,
          picks.length ? 'READY' : 'EMPTY',
          JSON.stringify(picks),
          RETRY_INTERVAL_MS
        ]
      );

      return {
        date: targetDate,
        status: picks.length ? 'READY' : 'EMPTY',
        count: picks.length,
        analyzedGames: games.length
      };
    } catch (error) {
      await client.query(
        `UPDATE ${TABLE}
         SET status = 'ERROR',
             last_attempt_at = NOW(),
             next_retry_at = NOW() + ($2 * INTERVAL '1 millisecond'),
             retry_count = retry_count + 1,
             last_error = LEFT($3, 2000),
             updated_at = NOW()
         WHERE publication_date = $1`,
        [targetDate, RETRY_INTERVAL_MS, error.message || 'Erreur inconnue']
      );
      throw error;
    }
  });
}

async function publishBasketballDailyPicks(pool, targetDate = getAbidjanDate()) {
  assertPool(pool);

  return withBasketballPublicationLock(pool, async client => {
    const result = await client.query(
      `UPDATE ${TABLE}
       SET status = 'PUBLISHED',
           published_picks = prepared_picks,
           published_at = NOW(),
           next_retry_at = NULL,
           updated_at = NOW()
       WHERE publication_date = $1
         AND status = 'READY'
         AND jsonb_typeof(prepared_picks) = 'array'
         AND jsonb_array_length(prepared_picks) > 0
       RETURNING published_picks`,
      [targetDate]
    );

    if (!result.rows.length) {
      const current = await client.query(
        `SELECT status, published_picks
         FROM ${TABLE}
         WHERE publication_date = $1`,
        [targetDate]
      );

      return {
        date: targetDate,
        published: current.rows[0]?.status === 'PUBLISHED',
        count: Array.isArray(current.rows[0]?.published_picks)
          ? current.rows[0].published_picks.length : 0,
        status: current.rows[0]?.status || 'NOT_PREPARED'
      };
    }

    return {
      date: targetDate,
      published: true,
      count: result.rows[0].published_picks.length,
      status: 'PUBLISHED'
    };
  });
}

async function runBasketballDailyPublication(
  pool,
  basketballService,
  targetDate = getAbidjanDate()
) {
  const prepared = await prepareBasketballDailyPicks(
    pool,
    basketballService,
    targetDate
  );

  if (prepared.status === 'READY' || prepared.status === 'PUBLISHED') {
    if (prepared.status === 'PUBLISHED') return prepared;
    return publishBasketballDailyPicks(pool, targetDate);
  }

  return prepared;
}

async function getActiveBasketballDailyPicks(
  pool,
  targetDate = getAbidjanDate()
) {
  assertPool(pool);

  const result = await pool.query(
    `SELECT publication_date, published_picks, published_at
     FROM ${TABLE}
     WHERE publication_date = $1
       AND status = 'PUBLISHED'
     LIMIT 1`,
    [targetDate]
  );

  if (!result.rows.length) {
    return {
      date: targetDate,
      published: false,
      picks: [],
      updatedAt: null
    };
  }

  return {
    date: targetDate,
    published: true,
    picks: result.rows[0].published_picks,
    updatedAt: result.rows[0].published_at
  };
}

function startBasketballDailyPublicationScheduler(pool, basketballService) {
  assertPool(pool);

  if (!basketballService) {
    throw new Error('Service Basketball requis pour le programmateur quotidien.');
  }

  let stopped = false;
  let timer = null;
  let running = false;

  async function tick() {
    if (stopped || running) return;
    running = true;

    try {
      const today = getAbidjanDate();
      const result = await runBasketballDailyPublication(
        pool,
        basketballService,
        today
      );

      if (result.status === 'PUBLISHED') {
        console.log(
          `BATBOT Basketball : ${result.count} publication(s) Premium active(s) pour ${today}.`
        );
      } else if (result.status === 'EMPTY' || result.status === 'ERROR') {
        console.log(
          `BATBOT Basketball : aucune publication admissible pour ${today}; nouvelle tentative dans 30 minutes.`
        );
      }
    } catch (error) {
      console.error(
        'BATBOT Basketball : préparation quotidienne impossible :',
        error.message
      );
    } finally {
      running = false;
      if (!stopped) {
        timer = setTimeout(tick, RETRY_INTERVAL_MS);
        timer.unref?.();
      }
    }
  }

  // Vérification immédiate au démarrage, puis reprise périodique.
  void tick();

  console.log(
    'BATBOT Basketball : programmateur des publications Premium actif (reprise toutes les 30 minutes).'
  );

  return function stopScheduler() {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = {
  initializeBasketballDailyPublications,
  prepareBasketballDailyPicks,
  publishBasketballDailyPicks,
  runBasketballDailyPublication,
  getActiveBasketballDailyPicks,
  startBasketballDailyPublicationScheduler,
  withBasketballPublicationLock,
  LOCK_ID,
  RETRY_INTERVAL_MS
};
