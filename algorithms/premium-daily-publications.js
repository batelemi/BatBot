'use strict';

const { sendPushNotificationDetailed } = require('./firebase-push');
const { isPremiumLeague } = require('./daily-publication-policy');

const {
  getAbidjanDate,
  getNextDate,
  getAbidjanMidnight,
  fetchDailyFixturesCached,
  evaluateDailyPick
} = require('./free-daily-predictions');

const {
  analyzeSportApiMatches,
  getCachedSportApiFixtureDetails
} = require('./sportapi-odds-service');

const STATE_KEY = 'batbot_premium_daily_publications_v1';
const LOCK_ID = 728451904;
const MIN_THEORETICAL_ODDS = 1.50;
const MAX_THEORETICAL_ODDS = 3.00;

function selectPremiumMarket(options) {
  if (!Array.isArray(options)) return null;

  return options
    .map(option => {
      const probability = Number(option?.probability);
      if (!Number.isFinite(probability) || probability <= 0 || probability > 100) {
        return null;
      }

      const theoreticalOdds = 100 / probability;
      if (
        theoreticalOdds < MIN_THEORETICAL_ODDS ||
        theoreticalOdds > MAX_THEORETICAL_ODDS
      ) {
        return null;
      }

      return {
        ...option,
        probability,
        theoreticalOdds,
        displayedTheoreticalOdds: Number(theoreticalOdds.toFixed(2))
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.probability - a.probability)[0] || null;
}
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
    CREATE TABLE IF NOT EXISTS batbot_premium_push_outbox (
      id BIGSERIAL PRIMARY KEY,
      event_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS batbot_premium_push_deliveries (
      id BIGSERIAL PRIMARY KEY,
      outbox_id BIGINT NOT NULL REFERENCES batbot_premium_push_outbox(id) ON DELETE CASCADE,
      push_token_id BIGINT NOT NULL REFERENCES batbot_push_tokens(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (outbox_id, push_token_id)
    )
  `);

  await pool.query(`
    INSERT INTO batbot_premium_daily_state (state_key)
    VALUES ($1)
    ON CONFLICT (state_key) DO NOTHING
  `, [STATE_KEY]);
  await pool.query(`
    ALTER TABLE batbot_premium_push_outbox
    ADD COLUMN IF NOT EXISTS had_tokens BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await pool.query(`
    UPDATE batbot_premium_push_outbox o
    SET had_tokens = TRUE
    WHERE EXISTS (
      SELECT 1
      FROM batbot_premium_push_deliveries d
      WHERE d.outbox_id = o.id
    )
  `);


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
    const diagnostic = {
      fixturesReceived: 0,
      premiumLeague: 0,
      rejectedDate: 0,
      rejectedStatus: 0,
      rejectedTeamIds: 0,
      candidates: 0,
      analyzed: 0,
      notReady: 0,
      insufficientData: 0,
      missingOptions: 0,
      noEligibleMarket: 0,
      selected: 0
    };

    for (const date of dates) {
      const response = await fetchDailyFixturesCached(date);

      for (const fixture of response.fixtures || []) {
        diagnostic.fixturesReceived++;

        if (!isPremiumLeague(fixture)) continue;
        diagnostic.premiumLeague++;

        const kickoff = new Date(fixture?.fixture?.date || '');

        if (
          !Number.isFinite(kickoff.getTime()) ||
          kickoff < start ||
          kickoff >= end
        ) {
          diagnostic.rejectedDate++;
          continue;
        }

        if (fixture?.fixture?.status?.short !== 'NS') {
          diagnostic.rejectedStatus++;
          continue;
        }

        if (!fixture?.teams?.home?.id || !fixture?.teams?.away?.id) {
          diagnostic.rejectedTeamIds++;
          continue;
        }

        fixturesById.set(String(fixture.fixture.id), fixture);
      }
    }

    const candidates = [...fixturesById.values()].sort(
      (a, b) => new Date(a.fixture.date).getTime() - new Date(b.fixture.date).getTime()
    );

    diagnostic.candidates = candidates.length;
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
        diagnostic.analyzed++;
        const model = result.model || {};
        const code = model.recommendationCode;

        if (result.sufficientData !== true) {
          diagnostic.insufficientData++;
          continue;
        }

        if (result.ready !== true) {
          diagnostic.notReady++;
          continue;
        }

        if (!Array.isArray(model.options)) {
          diagnostic.missingOptions++;
          continue;
        }

        const selected = selectPremiumMarket(model.options);

        if (!selected) {
          diagnostic.noEligibleMarket++;
          continue;
        }

        diagnostic.selected++;

        const probability = selected.probability;
        const theoreticalOdds = selected.displayedTheoreticalOdds;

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

    console.log(
      `BATBOT PREMIUM DIAGNOSTIC ${targetDate} : ` +
      JSON.stringify({ ...diagnostic, finalPublications: picks.length })
    );

    const saved = await client.query(`
      UPDATE batbot_premium_daily_state
      SET prepared_for = $2::date,
          prepared_picks = $3::jsonb,
          updated_at = NOW()
      WHERE state_key = $1
        AND (
          prepared_for IS DISTINCT FROM $2::date
          OR COALESCE(jsonb_array_length(prepared_picks), 0) = 0
        )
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

    const originalPicks = prepared.rows[0].prepared_picks;

    if (!Array.isArray(originalPicks)) {
      throw new Error(`Préparation Premium invalide pour le ${targetDate}.`);
    }

    const picks = originalPicks.filter(pick =>
      isPremiumLeague({ league: { id: pick?.league?.id } })
    );

    if (picks.length === 0) {
      return {
        published: false,
        empty: true,
        date: targetDate,
        picks: [],
        reason: 'Aucun pronostic issu d’une compétition Premium autorisée.'
      };
    }

    const result = await client.query(`
      UPDATE batbot_premium_daily_state
      SET published_for = prepared_for,
          published_picks = $3::jsonb,
          prepared_for = NULL,
          prepared_picks = '[]'::jsonb,
          updated_at = NOW()
      WHERE state_key = $1
        AND prepared_for = $2::date
        AND published_for IS DISTINCT FROM $2::date
      RETURNING published_for, published_picks
    `, [STATE_KEY, targetDate, JSON.stringify(picks)]);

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

  const storedPicks = result.rows[0].published_picks;
  const picks = Array.isArray(storedPicks)
    ? storedPicks.filter(pick => {
        const probability = Number(pick?.market?.probability);

        if (!Number.isFinite(probability) || probability <= 0 || probability > 100) {
          return false;
        }

        const theoreticalOdds = 100 / probability;

        return (
          theoreticalOdds >= MIN_THEORETICAL_ODDS &&
          theoreticalOdds <= MAX_THEORETICAL_ODDS
        );
      })
    : [];

  return {
    date: today,
    published: true,
    picks,
    updatedAt: result.rows[0].updated_at
  };
}

function readPremiumStatValue(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const match = String(value).replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const number = Number(match[0]);
  return Number.isFinite(number) ? number : null;
}

function evaluatePremiumStatisticalPick(code, details) {
  if (typeof code !== 'string' || !details) return null;

  const match = code.match(
    /^(FIRSTHALFGOALS|SECONDHALFGOALS|SHOTS|SHOTSONTARGET|SHOTSOFFTARGET|PASSACCURACY|TACKLESUCCESS|EVENTGOALS|ASSISTS|REDCARDS|FOULS|PASSES|TACKLES|SAVES|YELLOWCARDS)_(OVER|UNDER)(\d+)$/
  );
  if (!match) return null;

  const [, market, direction, encodedLine] = match;
  const line = Number(encodedLine) / 10;
  if (!Number.isFinite(line)) return null;

  let actual;

  if (['FIRSTHALFGOALS', 'SECONDHALFGOALS'].includes(market)) {
    const fixture = details.fixture;
    if (!fixture) return null;

    const htHome = readPremiumStatValue(fixture.ht_home);
    const htAway = readPremiumStatValue(fixture.ht_away);
    const ftHome = readPremiumStatValue(fixture.home_score);
    const ftAway = readPremiumStatValue(fixture.away_score);

    if ([htHome, htAway, ftHome, ftAway].some(value => value === null)) {
      return null;
    }

    if (
      htHome < 0 || htAway < 0 ||
      ftHome < htHome || ftAway < htAway
    ) {
      return null;
    }

    actual = market === 'FIRSTHALFGOALS'
      ? htHome + htAway
      : (ftHome - htHome) + (ftAway - htAway);
  } else if (['EVENTGOALS', 'ASSISTS', 'REDCARDS'].includes(market)) {
    if (details.availability?.events !== true || !Array.isArray(details.events)) {
      return null;
    }

    const acceptedTypes = {
      EVENTGOALS: ['goal'],
      ASSISTS: ['assist'],
      REDCARDS: ['red_card', 'red card', 'red-card']
    }[market];

    actual = details.events.filter(event =>
      acceptedTypes.includes(String(event?.event_type || '').trim().toLowerCase())
    ).length;
  } else {
    if (details.availability?.statistics !== true) return null;

    const home = details.statistics?.home;
    const away = details.statistics?.away;
    if (!home || !away) return null;

    const fields = {
      SHOTS: 'shots',
      SHOTSONTARGET: 'shots_on_target',
      SHOTSOFFTARGET: 'shots_off_target',
      PASSACCURACY: 'pass_accuracy',
      TACKLESUCCESS: 'tackle_success',
      FOULS: 'fouls',
      PASSES: 'total_passes',
      TACKLES: 'tackles',
      SAVES: 'saves',
      YELLOWCARDS: 'yellow_cards'
    };

    const field = fields[market];
    const homeValue = readPremiumStatValue(home[field]);
    const awayValue = readPremiumStatValue(away[field]);

    if (homeValue === null || awayValue === null) return null;

    actual = ['PASSACCURACY', 'TACKLESUCCESS'].includes(market)
      ? (homeValue + awayValue) / 2
      : homeValue + awayValue;
  }

  return direction === 'OVER' ? actual > line : actual < line;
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

    const updatedPicks = await Promise.all(picks.map(async pick => {
      if (pick.status !== 'pending') return pick;

      const fixture = fixturesById.get(String(pick.fixtureId));
      if (!fixture) return pick;

      const status = fixture.fixture?.status?.short;
      const home = fixture.goals?.home;
      const away = fixture.goals?.away;

      if (status !== 'FT' || home == null || away == null) return pick;

      let correct = evaluateDailyPick(pick.market?.code, home, away);

      if (correct === null) {
        try {
          const details = await getCachedSportApiFixtureDetails(pick.fixtureId);
          correct = evaluatePremiumStatisticalPick(pick.market?.code, details);
        } catch (error) {
          console.error(
            '[PREMIUM DAILY] Impossible de lire les statistiques du match:',
            pick.fixtureId,
            error.message
          );
          return pick;
        }
      }

      if (correct === null) return pick;

      settledCount++;

      return {
        ...pick,
        status: correct ? 'validated' : 'not_validated',
        statusLabel: correct ? 'VALIDÉ' : 'NON VALIDÉ',
        score: { home: Number(home), away: Number(away) },
        settledAt: new Date().toISOString()
      };
    }));

    if (settledCount > 0) {
      await client.query('BEGIN');
      try {
        for (const pick of updatedPicks) {
          if (pick.status !== 'validated') continue;

          const previous = picks.find(oldPick =>
            String(oldPick.fixtureId) === String(pick.fixtureId) &&
            String(oldPick.market?.code || '') === String(pick.market?.code || '')
          );

          if (!previous || previous.status !== 'pending') continue;

          const eventKey = [
            today,
            String(pick.fixtureId),
            String(pick.market?.code || '')
          ].join(':');

          const title = 'Pronostic Premium validé !';
          const body = `${pick.homeTeam?.name || 'Équipe domicile'} - ${pick.awayTeam?.name || 'Équipe extérieure'} : pronostic ${pick.market?.name || pick.market?.code || 'Premium'} validé.`;

          await client.query(`
            INSERT INTO batbot_premium_push_outbox
              (event_key, title, body, url)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (event_key) DO NOTHING
          `, [
            eventKey,
            title,
            body,
            'https://www.batbot.pro/'
          ]);
        }

        await client.query(`
          UPDATE batbot_premium_daily_state
          SET published_picks = $2::jsonb, updated_at = NOW()
          WHERE state_key = $1
        `, [STATE_KEY, JSON.stringify(updatedPicks)]);

        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }

    return { updated: settledCount > 0, settledCount, picks: updatedPicks };
  });
}


async function processPremiumPushOutbox() {
  if (!databasePool) return;

  const client = await databasePool.connect();
  let locked = false;

  try {
    const lock = await client.query(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [728451905]
    );
    locked = lock.rows[0]?.locked === true;
    if (!locked) return;

    const events = await client.query(`
      SELECT id, title, body, url
      FROM batbot_premium_push_outbox
      WHERE sent_at IS NULL
      ORDER BY id
      LIMIT 50
    `);

    for (const event of events.rows) {
      const tokens = await client.query(`
        SELECT t.id
        FROM batbot_push_tokens t
        JOIN users u ON u.id = t.user_id
        WHERE COALESCE(u.disabled, FALSE) = FALSE
      `);

      if (!tokens.rows.length) continue;

      for (const device of tokens.rows) {
        await client.query(`
          INSERT INTO batbot_premium_push_deliveries
            (outbox_id, push_token_id)
          VALUES ($1, $2)
          ON CONFLICT (outbox_id, push_token_id) DO NOTHING
        `, [event.id, device.id]);
      }

      await client.query(`
        UPDATE batbot_premium_push_outbox
        SET had_tokens = TRUE
        WHERE id = $1
      `, [event.id]);

const pending = await client.query(`
        SELECT d.id, d.push_token_id, t.token
        FROM batbot_premium_push_deliveries d
        JOIN batbot_push_tokens t ON t.id = d.push_token_id
        JOIN users u ON u.id = t.user_id
        WHERE d.outbox_id = $1
          AND COALESCE(u.disabled, FALSE) = FALSE
          AND d.sent_at IS NULL
          AND d.attempts < 10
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
            await client.query(
              'DELETE FROM batbot_push_tokens WHERE id = $1',
              [delivery.push_token_id]
            );

            console.log('[PUSH] Jeton Firebase invalide supprimé.');
            continue;
          }

          await client.query(`
            UPDATE batbot_premium_push_deliveries
            SET sent_at = CASE WHEN $2 THEN NOW() ELSE sent_at END,
                attempts = attempts + 1,
                last_error = $3
            WHERE id = $1
          `, [
            delivery.id,
            result.success,
            result.success ? null : result.error
          ]);
        } catch (error) {
          await client.query(`
            UPDATE batbot_premium_push_deliveries
            SET attempts = attempts + 1, last_error = $2
            WHERE id = $1
          `, [
            delivery.id,
            String(error.message || error).slice(0, 500)
          ]);
        }
      }

      await client.query(`
        UPDATE batbot_premium_push_outbox o
        SET sent_at = NOW()
        WHERE o.id = $1
          AND o.had_tokens = TRUE
          AND NOT EXISTS (
            SELECT 1
            FROM batbot_premium_push_deliveries d
            WHERE d.outbox_id = o.id
              AND d.sent_at IS NULL
              AND d.attempts < 10
          )
      `, [event.id]);
    }
  } catch (error) {
    console.error('[PREMIUM PUSH] Erreur de traitement:', error.message);
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [728451905]);
      } catch (_) {}
    }
    client.release();
  }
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
        let preparationAttempted = false;

        if (!result.published && !result.empty) {
          preparationAttempted = true;
          const preparation = await preparePremiumDailyPicks(date);

          if (!preparation.skipped && preparation.prepared) {
            result = await publishPremiumDailyPicks(date);
          }
        }

        if (result.empty) {
          console.log(`BATBOT : aucune publication Premium admissible pour ${date}. Nouvelle tentative dans 5 minutes.`);

          if (!preparationAttempted) {
            const preparation = await preparePremiumDailyPicks(date);

            if (!preparation.skipped && preparation.prepared === true && preparation.count > 0) {
              result = await publishPremiumDailyPicks(date);
            }
          }

          if (result.published === true) {
            schedulePublication();
            return;
          }

          schedulePublication(RETRY_INTERVAL_MS, date);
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
        await processPremiumPushOutbox();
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
  evaluatePremiumStatisticalPick,
  selectPremiumMarket,
  startPremiumDailyPublicationScheduler
};
