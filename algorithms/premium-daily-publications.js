'use strict';

const {
  getAbidjanDate,
  getNextDate,
  getAbidjanMidnight,
  fetchDailyFixturesCached,
  evaluateDailyPick
} = require('./free-daily-predictions');

const { analyzeSportApiMatches } = require('./sportapi-odds-service');

const STATE_KEY = 'batbot_premium_daily_publications_v1';
const LOCK_ID = 728451904;
const MIN_THEORETICAL_ODDS = 1.20;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;

let databasePool = null;

async function initializePremiumDailyPublications(pool) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new Error('Connexion PostgreSQL invalide pour les publications Premium.');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS batbot_premium_daily_state (
      state_key TEXT PRIMARY KEY,
      prepared_for DATE,
      prepared_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
      published_for DATE,
      published_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    INSERT INTO batbot_premium_daily_state (state_key)
    VALUES ($1)
    ON CONFLICT (state_key) DO NOTHING
  `, [STATE_KEY]);

  databasePool = pool;
  console.log('BATBOT : stockage des publications quotidiennes Premium initialisé.');
}

async function withPremiumLock(callback) {
  if (!databasePool) {
    throw new Error('Service des publications Premium non initialisé.');
  }

  const client = await databasePool.connect();
  let locked = false;

  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [LOCK_ID]
    );

    locked = result.rows[0]?.locked === true;

    if (!locked) {
      return { skipped: true, reason: 'Une autre instance traite déjà les publications Premium.' };
    }

    return await callback(client);
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
      } catch (error) {
        console.error('BATBOT : erreur de libération du verrou Premium :', error.message);
      }
    }
    client.release();
  }
}

async function preparePremiumDailyPicks(targetDate) {
  return withPremiumLock(async client => {
    const now = new Date();
    const start = targetDate === getAbidjanDate(now)
      ? now
      : getAbidjanMidnight(targetDate);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    const dates = [targetDate];
    const lastIncludedMoment = new Date(end.getTime() - 1);

    if (getAbidjanDate(lastIncludedMoment) !== targetDate) {
      dates.push(getNextDate(targetDate));
    }

    const fixturesById = new Map();

    for (const date of dates) {
      const response = await fetchDailyFixturesCached(date);

      for (const fixture of response.fixtures || []) {
        const kickoff = new Date(fixture?.fixture?.date || '');

        if (
          !Number.isFinite(kickoff.getTime()) ||
          kickoff < start ||
          kickoff >= end ||
          fixture?.fixture?.status?.short !== 'NS' ||
          !fixture?.teams?.home?.id ||
          !fixture?.teams?.away?.id
        ) {
          continue;
        }

        fixturesById.set(String(fixture.fixture.id), fixture);
      }
    }

    const candidates = [...fixturesById.values()].sort(
      (a, b) => new Date(a.fixture.date).getTime() - new Date(b.fixture.date).getTime()
    );

    const qualified = [];

    for (let index = 0; index < candidates.length; index += 2) {
      const batch = candidates.slice(index, index + 2);
      const analysis = await analyzeSportApiMatches(batch);

      if (
        !analysis ||
        !Array.isArray(analysis.matches) ||
        analysis.matches.length !== batch.length
      ) {
        throw new Error(`Réponse d'analyse Premium incomplète pour le lot de ${batch.length} match(s).`);
      }

      for (const result of analysis.matches) {
        const model = result.model || {};
        const code = model.recommendationCode;

        if (
          result.ready !== true ||
          result.sufficientData !== true ||
          !code ||
          !Array.isArray(model.options)
        ) {
          continue;
        }

        const selected = model.options.find(option =>
          option.code === code &&
          Number.isFinite(Number(option.probability)) &&
          Number(option.probability) > 0 &&
          Number(option.probability) <= 100
        );

        if (!selected) continue;

        const probability = Number(selected.probability);
        const theoreticalOdds = Number((100 / probability).toFixed(2));

        if (theoreticalOdds < MIN_THEORETICAL_ODDS) continue;

        const fixture = result.fixture;
        const fixtureId = String(fixture?.fixture?.id || '');
        if (!fixtureId) continue;

        qualified.push({
          fixtureId,
          kickoff: fixture.fixture.date,
          league: {
            id: fixture.league?.id || null,
            name: fixture.league?.name || 'Compétition inconnue',
            emblem: fixture.league?.emblem || null
          },
          homeTeam: result.homeTeam,
          awayTeam: result.awayTeam,
          market: {
            code: selected.code,
            name: selected.name,
            probability,
            theoreticalOdds,
            risk: selected.risk || null
          },
          status: 'pending',
          score: null
        });
      }
    }

    const picks = [...new Map(qualified.map(pick => [pick.fixtureId, pick])).values()]
      .sort((a, b) => b.market.probability - a.market.probability);

    const saved = await client.query(`
      UPDATE batbot_premium_daily_state
      SET prepared_for = $2::date,
          prepared_picks = $3::jsonb,
          updated_at = NOW()
      WHERE state_key = $1
        AND prepared_for IS DISTINCT FROM $2::date
        AND published_for IS DISTINCT FROM $2::date
      RETURNING prepared_for
    `, [STATE_KEY, targetDate, JSON.stringify(picks)]);

    if (!saved.rows.length) {
      const existing = await client.query(`
        SELECT
          CASE
            WHEN prepared_for = $2::date THEN prepared_picks
            WHEN published_for = $2::date THEN published_picks
          END AS picks,
          (published_for = $2::date) AS already_published
        FROM batbot_premium_daily_state
        WHERE state_key = $1
          AND (prepared_for = $2::date OR published_for = $2::date)
      `, [STATE_KEY, targetDate]);

      if (!existing.rows.length) {
        throw new Error(`Impossible de confirmer la préparation Premium du ${targetDate}.`);
      }

      return {
        prepared: true,
        alreadyPrepared: true,
        alreadyPublished: existing.rows[0].already_published === true,
        date: targetDate,
        count: (existing.rows[0].picks || []).length,
        picks: existing.rows[0].picks || []
      };
    }

    console.log(`BATBOT : ${picks.length} publication(s) Premium préparée(s) pour le ${targetDate}.`);

    return { prepared: true, alreadyPrepared: false, date: targetDate, count: picks.length, picks };
  });
}

async function publishPremiumDailyPicks(targetDate) {
  return withPremiumLock(async client => {
    const active = await client.query(`
      SELECT published_for, published_picks
      FROM batbot_premium_daily_state
      WHERE state_key = $1 AND published_for = $2::date
    `, [STATE_KEY, targetDate]);

    if (active.rows.length) {
      return {
        published: true,
        alreadyPublished: true,
        date: active.rows[0].published_for,
        picks: active.rows[0].published_picks
      };
    }

    const prepared = await client.query(`
      SELECT prepared_picks
      FROM batbot_premium_daily_state
      WHERE state_key = $1 AND prepared_for = $2::date
    `, [STATE_KEY, targetDate]);

    if (!prepared.rows.length) {
      return { published: false, reason: 'Aucune préparation Premium disponible.' };
    }

    const picks = prepared.rows[0].prepared_picks || [];

    if (!Array.isArray(picks) || picks.length === 0) {
      return { published: false, empty: true, date: targetDate, picks: [] };
    }

    const result = await client.query(`
      UPDATE batbot_premium_daily_state
      SET published_for = prepared_for,
          published_picks = prepared_picks,
          prepared_for = NULL,
          prepared_picks = '[]'::jsonb,
          updated_at = NOW()
      WHERE state_key = $1
        AND prepared_for = $2::date
        AND published_for IS DISTINCT FROM $2::date
      RETURNING published_for, published_picks
    `, [STATE_KEY, targetDate]);

    if (!result.rows.length) {
      return { published: false, reason: 'Publication Premium déjà traitée ou préparation absente.' };
    }

    console.log(`BATBOT : publication Premium du ${targetDate} effectuée (${picks.length} match(s)).`);

    return {
      published: true,
      date: result.rows[0].published_for,
      picks: result.rows[0].published_picks
    };
  });
}

async function getActivePremiumDailyPicks() {
  if (!databasePool) {
    throw new Error('Service des publications Premium non initialisé.');
  }

  const today = getAbidjanDate();
  const result = await databasePool.query(`
    SELECT published_for, published_picks, updated_at
    FROM batbot_premium_daily_state
    WHERE state_key = $1 AND published_for = $2::date
  `, [STATE_KEY, today]);

  if (!result.rows.length) {
    return { date: today, published: false, picks: [] };
  }

  return {
    date: today,
    published: true,
    picks: result.rows[0].published_picks,
    updatedAt: result.rows[0].updated_at
  };
}

async function updatePremiumDailyPickResults() {
  return withPremiumLock(async client => {
    const today = getAbidjanDate();
    const state = await client.query(`
      SELECT published_picks
      FROM batbot_premium_daily_state
      WHERE state_key = $1 AND published_for = $2::date
    `, [STATE_KEY, today]);

    if (!state.rows.length) {
      return { updated: false, reason: 'Aucune publication Premium active.' };
    }

    const picks = state.rows[0].published_picks || [];
    const pending = picks.filter(pick => pick.status === 'pending');

    if (!pending.length) {
      return { updated: false, reason: 'Tous les matchs Premium sont déjà réglés.' };
    }

    const dates = [...new Set(
      pending.map(pick => String(pick.kickoff || '').slice(0, 10))
        .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date))
    )];

    const fixturesById = new Map();

    for (const date of dates) {
      const response = await fetchDailyFixturesCached(date);
      for (const fixture of response.fixtures || []) {
        fixturesById.set(String(fixture.fixture.id), fixture);
      }
    }

    let settledCount = 0;

    const updatedPicks = picks.map(pick => {
      if (pick.status !== 'pending') return pick;

      const fixture = fixturesById.get(String(pick.fixtureId));
      if (!fixture) return pick;

      const status = fixture.fixture?.status?.short;
      const home = fixture.goals?.home;
      const away = fixture.goals?.away;

      if (status !== 'FT' || home == null || away == null) return pick;

      const correct = evaluateDailyPick(pick.market?.code, home, away);
      if (correct === null) return pick;

      settledCount++;

      return {
        ...pick,
        status: correct ? 'validated' : 'not_validated',
        statusLabel: correct ? 'VALIDÉ' : 'NON VALIDÉ',
        score: { home: Number(home), away: Number(away) },
        settledAt: new Date().toISOString()
      };
    });

    if (settledCount > 0) {
      await client.query(`
        UPDATE batbot_premium_daily_state
        SET published_picks = $2::jsonb, updated_at = NOW()
        WHERE state_key = $1
      `, [STATE_KEY, JSON.stringify(updatedPicks)]);
    }

    return { updated: settledCount > 0, settledCount, picks: updatedPicks };
  });
}

function millisecondsUntilAbidjanTime(hour, minute) {
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(hour, minute, 0, 0);

  if (target.getTime() <= now.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }

  return target.getTime() - now.getTime();
}

function startPremiumDailyPublicationScheduler() {
  if (!databasePool) {
    throw new Error('Initialisez le service Premium avant son programmateur.');
  }

  let stopped = false;
  let preparationTimer = null;
  let publicationTimer = null;
  let resultsTimer = null;

  function schedulePreparation(delay = millisecondsUntilAbidjanTime(23, 30), targetDate = null) {
    if (stopped) return;

    preparationTimer = setTimeout(async () => {
      const today = getAbidjanDate();
      const date = targetDate && targetDate >= today ? targetDate : getNextDate(today);

      try {
        const result = await preparePremiumDailyPicks(date);
        if (result.skipped || result.prepared !== true) {
          schedulePreparation(RETRY_INTERVAL_MS, date);
          return;
        }
        schedulePreparation();
      } catch (error) {
        console.error('BATBOT : préparation quotidienne Premium impossible :', error.message);
        schedulePreparation(RETRY_INTERVAL_MS, date);
      }
    }, delay);

    preparationTimer.unref();
  }

  function schedulePublication(delay = millisecondsUntilAbidjanTime(0, 0), targetDate = null) {
    if (stopped) return;

    publicationTimer = setTimeout(async () => {
      const date = targetDate || getAbidjanDate();

      try {
        let result = await publishPremiumDailyPicks(date);

        if (!result.published && !result.empty) {
          const preparation = await preparePremiumDailyPicks(date);
          if (!preparation.skipped && preparation.prepared) {
            result = await publishPremiumDailyPicks(date);
          }
        }

        if (result.empty) {
          console.log(`BATBOT : aucune publication Premium admissible pour ${date}.`);
          schedulePublication();
          return;
        }

        if (result.skipped || result.published !== true) {
          schedulePublication(RETRY_INTERVAL_MS, date);
          return;
        }

        schedulePublication();
      } catch (error) {
        console.error('BATBOT : publication quotidienne Premium impossible :', error.message);
        schedulePublication(RETRY_INTERVAL_MS, date);
      }
    }, delay);

    publicationTimer.unref();
  }

  function scheduleResultsUpdate() {
    if (stopped) return;

    resultsTimer = setTimeout(async () => {
      try {
        const result = await updatePremiumDailyPickResults();
        if (result.settledCount > 0) {
          console.log(`BATBOT : ${result.settledCount} résultat(s) Premium actualisé(s).`);
        }
      } catch (error) {
        console.error('BATBOT : actualisation des scores Premium impossible :', error.message);
      } finally {
        scheduleResultsUpdate();
      }
    }, 5 * 60 * 1000);

    resultsTimer.unref();
  }

  schedulePreparation();
  schedulePublication(0, getAbidjanDate());
  scheduleResultsUpdate();

  console.log('BATBOT : programmateur des publications Premium actif.');

  return function stopScheduler() {
    stopped = true;
    clearTimeout(preparationTimer);
    clearTimeout(publicationTimer);
    clearTimeout(resultsTimer);
  };
}

module.exports = {
  initializePremiumDailyPublications,
  preparePremiumDailyPicks,
  publishPremiumDailyPicks,
  getActivePremiumDailyPicks,
  updatePremiumDailyPickResults,
  startPremiumDailyPublicationScheduler
};
