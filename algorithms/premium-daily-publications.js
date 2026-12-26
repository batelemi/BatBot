'use strict';

const { sendPushNotificationDetailed } = require('./firebase-push');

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
    CREATE TABLE IF NOT EXISTS batbot_premium_daily_publications (
      publication_date DATE PRIMARY KEY,
      prepared_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
      published_picks JSONB NOT NULL DEFAULT '[]'::jsonb,
      preparation_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (preparation_status IN ('pending', 'empty', 'ready', 'published')),
      prepared_at TIMESTAMPTZ,
      last_attempt_at TIMESTAMPTZ,
      next_retry_at TIMESTAMPTZ,
      preparation_attempts INTEGER NOT NULL DEFAULT 0
        CHECK (preparation_attempts >= 0),
      published_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_batbot_premium_publications_retry
    ON batbot_premium_daily_publications
      (preparation_status, next_retry_at)
  `);

  // Import historique idempotent : une date déjà présente n'est jamais écrasée.
  await pool.query(`
    INSERT INTO batbot_premium_daily_publications (
      publication_date, published_picks, preparation_status,
      published_at, updated_at
    )
    SELECT published_for, COALESCE(published_picks, '[]'::jsonb),
           'published', updated_at, COALESCE(updated_at, NOW())
    FROM batbot_premium_daily_state
    WHERE state_key = $1 AND published_for IS NOT NULL
    ON CONFLICT (publication_date) DO NOTHING
  `, [STATE_KEY]);

  await pool.query(`
    INSERT INTO batbot_premium_daily_publications (
      publication_date, prepared_picks, preparation_status,
      prepared_at, last_attempt_at, next_retry_at,
      preparation_attempts, updated_at
    )
    SELECT prepared_for, COALESCE(prepared_picks, '[]'::jsonb),
      CASE WHEN jsonb_array_length(COALESCE(prepared_picks, '[]'::jsonb)) > 0
           THEN 'ready' ELSE 'empty' END,
      updated_at, updated_at,
      CASE WHEN jsonb_array_length(COALESCE(prepared_picks, '[]'::jsonb)) = 0
           THEN COALESCE(updated_at, NOW()) + INTERVAL '30 minutes'
           ELSE NULL END,
      1, COALESCE(updated_at, NOW())
    FROM batbot_premium_daily_state
    WHERE state_key = $1 AND prepared_for IS NOT NULL
    ON CONFLICT (publication_date) DO NOTHING
  `, [STATE_KEY]);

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
    ALTER TABLE batbot_premium_push_deliveries
      ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ
  `);
  await pool.query(`
    UPDATE batbot_premium_push_deliveries
    SET failed_at = COALESCE(failed_at, NOW()),
        next_attempt_at = NULL,
        last_error = COALESCE(last_error, 'Limite historique de 10 tentatives atteinte')
    WHERE sent_at IS NULL
      AND failed_at IS NULL
      AND attempts >= 10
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
  let releaseError = null;

  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [LOCK_ID]
    );

    locked = result.rows[0]?.locked === true;

    if (!locked) {
      return {
        skipped: true,
        reason: 'Une autre instance traite déjà les publications Premium.'
      };
    }

    return await callback(client);
  } finally {
    if (locked) {
      try {
        const unlockResult = await client.query(
          'SELECT pg_advisory_unlock($1) AS unlocked',
          [LOCK_ID]
        );

        if (unlockResult.rows[0]?.unlocked !== true) {
          releaseError = new Error(
            'Le verrou PostgreSQL Premium n’a pas été confirmé comme libéré.'
          );
          console.error('BATBOT :', releaseError.message);
        }
      } catch (error) {
        releaseError = error;
        console.error(
          'BATBOT : erreur de libération du verrou Premium :',
          error.message
        );
      }
    }

    client.release(releaseError || undefined);
  }
}


async function preparePremiumDailyPicks(targetDate) {
  return withPremiumLock(async client => {
    const existing = await client.query(`
      SELECT preparation_status, prepared_picks, published_picks,
             next_retry_at
      FROM batbot_premium_daily_publications
      WHERE publication_date = $1::date
      FOR UPDATE
    `, [targetDate]);

    if (existing.rows.length) {
      const row = existing.rows[0];

      if (row.preparation_status === 'published') {
        return {
          prepared: true,
          alreadyPublished: true,
          date: targetDate,
          count: (row.published_picks || []).length,
          picks: row.published_picks || []
        };
      }

      if (
        row.preparation_status === 'ready' &&
        Array.isArray(row.prepared_picks) &&
        row.prepared_picks.length > 0
      ) {
        return {
          prepared: true,
          alreadyPrepared: true,
          date: targetDate,
          count: row.prepared_picks.length,
          picks: row.prepared_picks
        };
      }

      if (
        row.next_retry_at &&
        new Date(row.next_retry_at).getTime() > Date.now()
      ) {
        return {
          prepared: false,
          retryDeferred: true,
          date: targetDate,
          reason: 'Nouvelle tentative différée.'
        };
      }
    }

    const now = new Date();
    const start = targetDate === getAbidjanDate(now)
      ? now
      : getAbidjanMidnight(targetDate);
    const end = getAbidjanMidnight(getNextDate(targetDate));
    const dates = [targetDate, getNextDate(targetDate)];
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

    let picks = [];

    try {
      for (const date of dates) {
        const response = await fetchDailyFixturesCached(date);

        for (const fixture of response.fixtures || []) {
          diagnostic.fixturesReceived++;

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

          if (
            !fixture?.teams?.home?.id ||
            !fixture?.teams?.away?.id
          ) {
            diagnostic.rejectedTeamIds++;
            continue;
          }

          fixturesById.set(String(fixture.fixture.id), fixture);
        }
      }

      const candidates = [...fixturesById.values()].sort(
        (a, b) =>
          new Date(a.fixture.date).getTime() -
          new Date(b.fixture.date).getTime()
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
          throw new Error(
            `Réponse d'analyse Premium incomplète pour le lot de ${batch.length} match(s).`
          );
        }

        for (const result of analysis.matches) {
          diagnostic.analyzed++;
          const model = result.model || {};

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

          const fixture = result.fixture;
          const fixtureId = String(fixture?.fixture?.id || '');

          if (!fixtureId) continue;

          diagnostic.selected++;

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
              probability: selected.probability,
              theoreticalOdds: selected.displayedTheoreticalOdds,
              risk: selected.risk || null
            },
            status: 'pending',
            score: null
          });
        }
      }

      picks = [...new Map(
        qualified.map(pick => [pick.fixtureId, pick])
      ).values()].sort(
        (a, b) => b.market.probability - a.market.probability
      );

    } catch (error) {
      const errorText = [
        error?.code || '',
        error?.status || '',
        error?.message || '',
        error?.name || ''
      ].join(' ').toUpperCase();

      let retryMinutes = 30;
      let retryReason = 'temporary_error';

      if (
        errorText.includes('SPORTAPI_MONTHLY_LIMIT') ||
        errorText.includes('MONTHLY_LIMIT')
      ) {
        const nextMonth = new Date();
        nextMonth.setUTCDate(1);
        nextMonth.setUTCHours(0, 0, 0, 0);
        nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);

        retryMinutes = Math.max(
          1,
          Math.ceil((nextMonth.getTime() - Date.now()) / 60000)
        );
        retryReason = 'monthly_quota';
      } else if (
        errorText.includes('SPORTAPI_DAILY_LIMIT') ||
        errorText.includes('DAILY_LIMIT')
      ) {
        const nextDay = new Date();
        nextDay.setUTCHours(24, 0, 0, 0);

        retryMinutes = Math.max(
          1,
          Math.ceil((nextDay.getTime() - Date.now()) / 60000)
        );
        retryReason = 'daily_quota';
      } else if (
        error?.code === 'SPORTAPI_PROVIDER_RATE_LIMIT' ||
        Number(error?.status) === 429
      ) {
        retryMinutes = 30;
        retryReason = 'provider_rate_limit';
      }

      await client.query(`
        INSERT INTO batbot_premium_daily_publications (
          publication_date,
          prepared_picks,
          preparation_status,
          last_attempt_at,
          next_retry_at,
          preparation_attempts,
          updated_at
        )
        VALUES (
          $1::date,
          '[]'::jsonb,
          'pending',
          NOW(),
          NOW() + ($2::text || ' minutes')::interval,
          1,
          NOW()
        )
        ON CONFLICT (publication_date) DO UPDATE SET
          prepared_picks = '[]'::jsonb,
          preparation_status = 'pending',
          last_attempt_at = NOW(),
          next_retry_at =
            NOW() + ($2::text || ' minutes')::interval,
          preparation_attempts =
            batbot_premium_daily_publications.preparation_attempts + 1,
          updated_at = NOW()
        WHERE batbot_premium_daily_publications.preparation_status
          IN ('pending', 'empty')
      `, [targetDate, retryMinutes]);

      console.error(
        `BATBOT PREMIUM PREPARATION DIFFÉRÉE ${targetDate} :`,
        JSON.stringify({
          reason: retryReason,
          retryMinutes,
          errorCode: error?.code || null,
          errorMessage: error?.message || 'Erreur inconnue'
        })
      );

      return {
        prepared: false,
        retryDeferred: true,
        date: targetDate,
        reason: retryReason,
        retryMinutes
      };
    }

    const retryMinutes = picks.length ? null : 30;

    await client.query(`
      INSERT INTO batbot_premium_daily_publications (
        publication_date,
        prepared_picks,
        preparation_status,
        prepared_at,
        last_attempt_at,
        next_retry_at,
        preparation_attempts,
        updated_at
      )
      VALUES (
        $1::date,
        $2::jsonb,
        CASE WHEN jsonb_array_length($2::jsonb) > 0
             THEN 'ready' ELSE 'empty' END,
        NOW(),
        NOW(),
        CASE WHEN $3::integer IS NULL THEN NULL
             ELSE NOW() + ($3::text || ' minutes')::interval
        END,
        1,
        NOW()
      )
      ON CONFLICT (publication_date) DO UPDATE SET
        prepared_picks = EXCLUDED.prepared_picks,
        preparation_status = EXCLUDED.preparation_status,
        prepared_at = NOW(),
        last_attempt_at = NOW(),
        next_retry_at = EXCLUDED.next_retry_at,
        preparation_attempts =
          batbot_premium_daily_publications.preparation_attempts + 1,
        updated_at = NOW()
      WHERE batbot_premium_daily_publications.preparation_status
        IN ('pending', 'empty')
        AND (
          batbot_premium_daily_publications.next_retry_at IS NULL
          OR batbot_premium_daily_publications.next_retry_at <= NOW()
        )
    `, [targetDate, JSON.stringify(picks), retryMinutes]);

    console.log(
      `BATBOT PREMIUM DIAGNOSTIC ${targetDate} : ` +
      JSON.stringify({
        ...diagnostic,
        finalPublications: picks.length
      })
    );

    return {
      prepared: true,
      alreadyPrepared: false,
      date: targetDate,
      count: picks.length,
      picks
    };
  });
}
async function publishPremiumDailyPicks(targetDate) {
  return withPremiumLock(async client => {
    const existing = await client.query(`
      SELECT published_picks
      FROM batbot_premium_daily_publications
      WHERE publication_date = $1::date
        AND preparation_status = 'published'
    `, [targetDate]);

    if (existing.rows.length) {
      return {
        published: true, alreadyPublished: true,
        date: targetDate, picks: existing.rows[0].published_picks
      };
    }

    const prepared = await client.query(`
      SELECT prepared_picks
      FROM batbot_premium_daily_publications
      WHERE publication_date = $1::date
        AND preparation_status = 'ready'
      FOR UPDATE
    `, [targetDate]);

    if (!prepared.rows.length) {
      return { published: false, reason: 'Aucune préparation Premium disponible.' };
    }

    const originalPicks = prepared.rows[0].prepared_picks;
    if (!Array.isArray(originalPicks)) {
      throw new Error(`Préparation Premium invalide pour le ${targetDate}.`);
    }

    const picks = originalPicks;

    if (!picks.length) {
      await client.query(`
        UPDATE batbot_premium_daily_publications
        SET preparation_status = 'empty',
            prepared_picks = '[]'::jsonb,
            next_retry_at = NOW() + INTERVAL '30 minutes',
            updated_at = NOW()
        WHERE publication_date = $1::date
          AND preparation_status <> 'published'
      `, [targetDate]);

      return {
        published: false, empty: true, date: targetDate,
        picks: [], reason: 'Aucun pronostic Premium admissible.'
      };
    }

    const result = await client.query(`
      UPDATE batbot_premium_daily_publications
      SET published_picks = $2::jsonb,
          preparation_status = 'published',
          published_at = NOW(),
          prepared_picks = '[]'::jsonb,
          next_retry_at = NULL,
          updated_at = NOW()
      WHERE publication_date = $1::date
        AND preparation_status = 'ready'
      RETURNING published_picks
    `, [targetDate, JSON.stringify(picks)]);

    if (!result.rows.length) {
      return { published: false, reason: 'Publication déjà traitée.' };
    }

    console.log(
      `BATBOT : publication Premium du ${targetDate} effectuée (${picks.length} match(s)).`
    );

    return {
      published: true, date: targetDate,
      picks: result.rows[0].published_picks
    };
  });
}



async function getActivePremiumDailyPicks() {
  if (!databasePool) {
    throw new Error('Service des publications Premium non initialisé.');
  }

  const today = getAbidjanDate();
  let lastDate = today;

  for (let i = 0; i < 7; i++) {
    lastDate = getNextDate(lastDate);
  }

  const result = await databasePool.query(`
    SELECT
      published_picks,
      published_at
    FROM batbot_premium_daily_publications
    WHERE publication_date BETWEEN $1::date AND $2::date
      AND preparation_status = 'published'
      AND jsonb_typeof(published_picks) = 'array'
      AND jsonb_array_length(published_picks) > 0
    ORDER BY publication_date ASC
  `, [today, lastDate]);

  const picksByDate = new Map();
  const publicationDates = new Map();
  const now = Date.now();

  for (const row of result.rows) {
    const picks = Array.isArray(row.published_picks)
      ? row.published_picks
      : [];

    for (const pick of picks) {
      const probability = Number(pick?.market?.probability);
      const kickoff = new Date(pick?.kickoff || '');
      const fixtureId = String(pick?.fixtureId || '');

      if (
        !Number.isFinite(probability) ||
        probability <= 0 ||
        probability > 100 ||
        !Number.isFinite(kickoff.getTime()) ||
        kickoff.getTime() < now ||
        !fixtureId
      ) {
        continue;
      }

      const matchDate = getAbidjanDate(kickoff);

      if (matchDate < today || matchDate > lastDate) {
        continue;
      }

      if (!picksByDate.has(matchDate)) {
        picksByDate.set(matchDate, new Map());
      }

      picksByDate.get(matchDate).set(fixtureId, pick);

      const previous = publicationDates.get(matchDate);

      if (
        !previous ||
        new Date(row.published_at).getTime() >
          new Date(previous).getTime()
      ) {
        publicationDates.set(matchDate, row.published_at);
      }
    }
  }

  const availableDates = [...picksByDate.keys()].sort();

  if (availableDates.length > 0) {
    const selectedDate = availableDates[0];

    const picks = [...picksByDate.get(selectedDate).values()]
      .sort((a, b) =>
        new Date(a.kickoff).getTime() -
        new Date(b.kickoff).getTime()
      );

    return {
      date: selectedDate,
      published: true,
      picks,
      updatedAt: publicationDates.get(selectedDate)
    };
  }

  return {
    date: today,
    published: false,
    picks: []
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
    const publications = await client.query(`
      SELECT
        TO_CHAR(publication_date, 'YYYY-MM-DD') AS publication_date,
        published_picks
      FROM batbot_premium_daily_publications
      WHERE preparation_status = 'published'
        AND jsonb_array_length(published_picks) > 0
      ORDER BY publication_date ASC
    `);

    const pendingPublications = publications.rows
      .map(row => ({
        date: row.publication_date,
        picks: Array.isArray(row.published_picks)
          ? row.published_picks
          : []
      }))
      .filter(row => row.picks.some(pick => pick.status === 'pending'));

    if (!pendingPublications.length) {
      return {
        updated: false,
        settledCount: 0,
        reason: 'Aucun pronostic Premium en attente de résultat.'
      };
    }

    const updatedPublications = [];
    let settledCount = 0;

    for (const publication of pendingPublications) {
      const picks = publication.picks;
      const pending = picks.filter(pick => pick.status === 'pending');

      const dates = [...new Set(
        pending
          .map(pick => String(pick.kickoff || '').slice(0, 10))
          .filter(date => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date))
      )];

      const fixturesById = new Map();

      for (const date of dates) {
        const response = await fetchDailyFixturesCached(date);

        for (const fixture of response.fixtures || []) {
          if (fixture?.fixture?.id != null) {
            fixturesById.set(String(fixture.fixture.id), fixture);
          }
        }
      }

      let publicationSettledCount = 0;

      const updatedPicks = await Promise.all(picks.map(async pick => {
        if (pick.status !== 'pending') return pick;

        const fixture = fixturesById.get(String(pick.fixtureId));
        if (!fixture) return pick;

        const status = fixture.fixture?.status?.short;
        const home = fixture.goals?.home;
        const away = fixture.goals?.away;

        if (status !== 'FT' || home == null || away == null) {
          return pick;
        }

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

        publicationSettledCount++;

        return {
          ...pick,
          status: correct ? 'validated' : 'not_validated',
          statusLabel: correct ? 'VALIDÉ' : 'NON VALIDÉ',
          score: {
            home: Number(home),
            away: Number(away)
          },
          settledAt: new Date().toISOString()
        };
      }));

      if (publicationSettledCount > 0) {
        updatedPublications.push({
          date: publication.date,
          oldPicks: picks,
          newPicks: updatedPicks
        });

        settledCount += publicationSettledCount;
      }
    }

    if (updatedPublications.length > 0) {
      await client.query('BEGIN');

      try {
        for (const publication of updatedPublications) {
          for (const pick of publication.newPicks) {
            if (pick.status !== 'validated') continue;

            const previous = publication.oldPicks.find(oldPick =>
              String(oldPick.fixtureId) === String(pick.fixtureId) &&
              String(oldPick.market?.code || '') === String(pick.market?.code || '')
            );

            if (!previous || previous.status !== 'pending') continue;

            const eventKey = [
              publication.date,
              String(pick.fixtureId),
              String(pick.market?.code || '')
            ].join(':');

            const title = 'Pronostic Premium validé !';
            const body =
              `${pick.homeTeam?.name || 'Équipe domicile'} - ` +
              `${pick.awayTeam?.name || 'Équipe extérieure'} : ` +
              `pronostic ${pick.market?.name || pick.market?.code || 'Premium'} validé.`;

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
            UPDATE batbot_premium_daily_publications
            SET published_picks = $2::jsonb,
                updated_at = NOW()
            WHERE publication_date = $1::date
              AND preparation_status = 'published'
          `, [
            publication.date,
            JSON.stringify(publication.newPicks)
          ]);
        }

        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }

    return {
      updated: settledCount > 0,
      settledCount,
      publicationsUpdated: updatedPublications.length
    };
  });
}


async function processPremiumPushOutbox() {
  if (!databasePool) return;

  const client = await databasePool.connect();
  let locked = false;

  try {
    const lock = await client.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [728451905]
    );

    locked = lock.rows[0]?.locked === true;
    if (!locked) return;

    const events = await client.query(`
      SELECT o.id, o.title, o.body, o.url
      FROM batbot_premium_push_outbox o
      WHERE o.sent_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM batbot_push_tokens t
          JOIN users u ON u.id = t.user_id
          WHERE t.invalidated_at IS NULL
            AND COALESCE(u.disabled, FALSE) = FALSE
            AND NOT EXISTS (
              SELECT 1
              FROM batbot_premium_push_deliveries d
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
        SELECT d.id, d.push_token_id, d.attempts, t.token
        FROM batbot_premium_push_deliveries d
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
              UPDATE batbot_premium_push_deliveries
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

            console.log('[PREMIUM PUSH] Jeton invalide désactivé, historique conservé.');
            continue;
          }

          if (result.success) {
            await client.query(`
              UPDATE batbot_premium_push_deliveries
              SET attempts = attempts + 1,
                  sent_at = NOW(),
                  failed_at = NULL,
                  next_attempt_at = NULL,
                  last_error = NULL
              WHERE id = $1
            `, [delivery.id]);
          } else {
            await client.query(`
              UPDATE batbot_premium_push_deliveries
              SET attempts = attempts + 1,
                  failed_at = CASE
                    WHEN attempts + 1 >= 10 THEN NOW()
                    ELSE NULL
                  END,
                  next_attempt_at = CASE
                    WHEN attempts + 1 >= 10 THEN NULL
                    ELSE NOW() + LEAST(60, (attempts + 1) * 5) * INTERVAL '1 minute'
                  END,
                  last_error = $2
              WHERE id = $1
            `, [
              delivery.id,
              String(result.error || 'Échec Firebase').slice(0, 500)
            ]);
          }
        } catch (error) {
          await client.query(`
            UPDATE batbot_premium_push_deliveries
            SET attempts = attempts + 1,
                failed_at = CASE
                  WHEN attempts + 1 >= 10 THEN NOW()
                  ELSE NULL
                END,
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
        UPDATE batbot_premium_push_outbox o
        SET sent_at = NOW()
        WHERE o.id = $1
          AND o.had_tokens = TRUE
          AND EXISTS (
            SELECT 1
            FROM batbot_push_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.invalidated_at IS NULL
              AND COALESCE(u.disabled, FALSE) = FALSE
          )
          AND NOT EXISTS (
            SELECT 1
            FROM batbot_push_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.invalidated_at IS NULL
              AND COALESCE(u.disabled, FALSE) = FALSE
              AND NOT EXISTS (
                SELECT 1
                FROM batbot_premium_push_deliveries d
                WHERE d.outbox_id = o.id
                  AND d.push_token_id = t.id
                  AND d.sent_at IS NOT NULL
              )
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
  let cycleTimer = null;
  let resultsTimer = null;
  let cycleRunning = false;

  async function runPublicationCycle() {
    if (stopped || cycleRunning) return;

    cycleRunning = true;

    try {
      const today = getAbidjanDate();
      const dates = [today];

      for (let offset = 0; offset < 7; offset++) {
        dates.push(getNextDate(dates[dates.length - 1]));
      }

      for (const date of dates) {
        if (stopped) break;

        try {
          const preparation = await preparePremiumDailyPicks(date);

          if (preparation.skipped) {
            console.log(
              `BATBOT PREMIUM : traitement différé pour ${date} (verrou occupé).`
            );
            continue;
          }

          if (preparation.alreadyPublished) {
            continue;
          }

          if (preparation.prepared !== true || preparation.count === 0) {
            continue;
          }

          const publication = await publishPremiumDailyPicks(date);

          if (publication.published && !publication.alreadyPublished) {
            console.log(
              `BATBOT PREMIUM : publication automatique du ${date} réussie (${publication.picks.length} match(s)).`
            );
          }
        } catch (error) {
          console.error(
            `BATBOT : traitement Premium impossible pour ${date} :`,
            error.message
          );
        }
      }
      const assignment = await databasePool.query(`
        WITH candidates AS (
          SELECT
            u.id AS user_id,
            MIN(p.publication_date) AS first_date
          FROM users u
          JOIN batbot_premium_daily_publications p
            ON p.publication_date >= u.premium_free_access_date
           AND p.publication_date >=
               (NOW() AT TIME ZONE 'Africa/Abidjan')::date
          WHERE u.premium_free_access_date IS NOT NULL
            AND p.preparation_status = 'published'
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(p.published_picks) = 'array'
                  THEN p.published_picks
                  ELSE '[]'::jsonb
                END
              ) AS expanded(item)
              WHERE CASE
                WHEN item->'market'->>'probability'
                     ~ '^[0-9]+([.][0-9]+)?$'
                THEN CASE
                  WHEN (item->'market'->>'probability')::numeric
                       BETWEEN 0.000001 AND 100
                  THEN
                    100 / (item->'market'->>'probability')::numeric
                    BETWEEN 1.50 AND 3.00
                  ELSE FALSE
                END
                ELSE FALSE
              END
            )
          GROUP BY u.id
        )
        UPDATE users u
        SET premium_free_access_publication_date = c.first_date
        FROM candidates c
        WHERE u.id = c.user_id
          AND (
            u.premium_free_access_publication_date IS NULL
            OR c.first_date < u.premium_free_access_publication_date
          )
      `);

      if (assignment.rowCount > 0) {
        console.log(
          `BATBOT PREMIUM : ${assignment.rowCount} accès gratuit(s) attribué(s) ou avancé(s).`
        );
      }

    } catch (error) {
      console.error(
        'BATBOT : cycle de préparation Premium impossible :',
        error.message
      );
    } finally {
      cycleRunning = false;

      if (!stopped) {
        cycleTimer = setTimeout(runPublicationCycle, RETRY_INTERVAL_MS);
        cycleTimer.unref();
      }
    }
  }

  function scheduleResultsUpdate() {
    if (stopped) return;

    resultsTimer = setTimeout(async () => {
      try {
        const result = await updatePremiumDailyPickResults();
        await processPremiumPushOutbox();

        if (result.settledCount > 0) {
          console.log(
            `BATBOT : ${result.settledCount} résultat(s) Premium actualisé(s) sur ${result.publicationsUpdated} publication(s).`
          );
        }
      } catch (error) {
        console.error(
          'BATBOT : actualisation des scores Premium impossible :',
          error.message
        );
      } finally {
        scheduleResultsUpdate();
      }
    }, RETRY_INTERVAL_MS);

    resultsTimer.unref();
  }

  runPublicationCycle();
  scheduleResultsUpdate();

  console.log(
    'BATBOT : programmateur Premium multi-dates actif (J à J+7).'
  );

  return function stopScheduler() {
    stopped = true;
    clearTimeout(cycleTimer);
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
  processPremiumPushOutbox,
  startPremiumDailyPublicationScheduler
};
