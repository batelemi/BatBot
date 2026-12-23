'use strict';

const assert = require('node:assert/strict');
const { initializeSportApiQuota } = require('./sportapi-quota');
const { normalizeFixture } = require('./sportapi-fixtures-service');
const {
  analyzeSportApiMatches,
  extractHistoryMatches,
  isFinishedMatch
} = require('./sportapi-odds-service');

assert.deepEqual(extractHistoryMatches({ matches: [1] }), [1]);
assert.deepEqual(extractHistoryMatches({ results: [2] }), [2]);
assert.deepEqual(extractHistoryMatches({ data: { matches: [3] } }), [3]);
assert.deepEqual(extractHistoryMatches({ data: { results: [4] } }), [4]);
assert.deepEqual(extractHistoryMatches({ data: [5] }), [5]);
assert.equal(isFinishedMatch({ status: 'PENS' }), true);

const flat = normalizeFixture({
  id: 100,
  date: '2026-10-16T18:00:00Z',
  status: 'Scheduled',
  home_team: 'Alpha FC',
  away_team: 'Beta FC',
  home_id: 11,
  away_id: 22,
  home_logo: 'https://example.test/alpha.png',
  away_logo: 'https://example.test/beta.png'
});
assert.equal(flat.teams.home.id, '11');
assert.equal(flat.teams.away.id, '22');
assert.equal(flat.teams.home.logo, 'https://example.test/alpha.png');
assert.equal(flat.teams.away.logo, 'https://example.test/beta.png');

const nested = normalizeFixture({
  id: 101,
  date: '2026-10-16T19:00:00Z',
  status: { short: 'NS', long: 'Not started' },
  teams: {
    home: { id: 31, name: 'Gamma', logo: 'https://example.test/gamma.png' },
    away: { id: 32, name: 'Delta', logo: 'https://example.test/delta.png' }
  }
});
assert.equal(nested.teams.home.id, '31');
assert.equal(nested.teams.home.logo, 'https://example.test/gamma.png');
assert.equal(nested.teams.away.id, '32');
assert.equal(nested.teams.away.logo, 'https://example.test/delta.png');


// Contrats variantes homeTeam/home_team_data
const variants = normalizeFixture({
  id: 102,
  date: '2026-10-16T20:00:00Z',
  status: 'NS',
  homeTeam: {
    id: 41,
    name: 'espn-304.png Mansfield Town',
    logo: 'https://example.test/mansfield.png'
  },
  away_team_data: {
    id: 42,
    name: 'Oxford United',
    logo: 'https://example.test/oxford.png'
  }
});
assert.ok(variants, 'Le format homeTeam/home_team_data doit être accepté');
assert.equal(variants.teams.home.id, '41');
assert.equal(variants.teams.away.id, '42');
assert.equal(variants.teams.home.name, 'Mansfield Town');
assert.equal(variants.teams.away.name, 'Oxford United');
assert.equal(variants.teams.home.logo, 'https://example.test/mansfield.png');
assert.equal(variants.teams.away.logo, 'https://example.test/oxford.png');

const objectNames = normalizeFixture({
  id: 103,
  date: '2026-10-16T21:00:00Z',
  status: 'NS',
  home_team: { id: 51, name: 'Africa Sports', logo: 'https://example.test/africa.png' },
  away_team: { id: 52, name: 'ASEC Mimosas', logo: 'https://example.test/asec.png' }
});
assert.ok(objectNames, 'Les objets home_team/away_team doivent être acceptés');
assert.equal(objectNames.teams.home.name, 'Africa Sports');
assert.equal(objectNames.teams.away.name, 'ASEC Mimosas');
assert.equal(objectNames.teams.home.logo, 'https://example.test/africa.png');
assert.equal(objectNames.teams.away.logo, 'https://example.test/asec.png');

// Les variantes de champs visuels et l'emblème de compétition sont conservés.
const visualVariants = normalizeFixture({
  id: 104,
  date: '2026-10-16T22:00:00Z',
  status: 'NS',
  teams: {
    home: { id: 61, name: 'Home Club', crest: 'https://cdn.sportapi.test/home' },
    away: { id: 62, name: 'Away Club', image_url: 'https://cdn.sportapi.test/away.webp' }
  },
  competition: {
    id: 8,
    name: 'Example League',
    emblem: 'https://cdn.sportapi.test/competition'
  }
});
assert.equal(visualVariants.teams.home.logo, 'https://cdn.sportapi.test/home');
assert.equal(visualVariants.teams.away.logo, 'https://cdn.sportapi.test/away.webp');
assert.equal(visualVariants.league.emblem, 'https://cdn.sportapi.test/competition');

// TEST MÉTADONNÉES SÉLECTIONS ET CLUBS
const teamMetadataFixture = normalizeFixture({
  id: 105,
  date: '2026-10-17T18:00:00Z',
  status: 'NS',
  home_geo: 'CG',
  away_geo: 'CI',
  home_short: 'Congo W',
  away_short: 'ASEC',
  teams: {
    home: {
      id: 71,
      name: 'Congo Women',
      country_code: 'CG',
      country_name: 'Congo',
      team_type: 'national',
      is_national: true
    },
    away: {
      id: 72,
      name: 'ASEC Mimosas',
      countryCode: 'CI',
      country: "Côte d'Ivoire",
      type: 'club',
      isNational: false,
      logo_file: 'https://example.test/asec.svg'
    }
  }
});

assert.ok(teamMetadataFixture, 'Les équipes avec métadonnées doivent être normalisées.');
assert.equal(teamMetadataFixture.teams.home.country_code, 'CG');
assert.equal(teamMetadataFixture.teams.home.country, 'Congo');
assert.equal(teamMetadataFixture.teams.home.geo, 'CG');
assert.equal(teamMetadataFixture.teams.home.short_name, 'Congo W');
assert.equal(teamMetadataFixture.teams.home.team_type, 'national');
assert.equal(teamMetadataFixture.teams.home.is_national, true);

assert.equal(teamMetadataFixture.teams.away.country_code, 'CI');
assert.equal(teamMetadataFixture.teams.away.country, "Côte d'Ivoire");
assert.equal(teamMetadataFixture.teams.away.geo, 'CI');
assert.equal(teamMetadataFixture.teams.away.short_name, 'ASEC');
assert.equal(teamMetadataFixture.teams.away.team_type, 'club');
assert.equal(teamMetadataFixture.teams.away.is_national, false);
assert.equal(teamMetadataFixture.teams.away.logo, 'https://example.test/asec.svg');

console.log('TEST MÉTADONNÉES SÉLECTIONS ET CLUBS : OK');

function historyFor(teamId) {
  return Array.from({ length: 6 }, (_, index) => {
    const isHome = index % 2 === 0;
    return {
      home_id: isHome ? teamId : 100 + index,
      away_id: isHome ? 200 + index : teamId,
      home_team: isHome ? `Team ${teamId}` : `Opponent ${index}`,
      away_team: isHome ? `Opponent ${index}` : `Team ${teamId}`,
      home_score: index % 3 === 0 ? 2 : 1,
      away_score: index % 3 === 1 ? 2 : 0,
      status: index === 5 ? 'PENS' : 'FT',
      date: `2026-10-${String(index + 1).padStart(2, '0')}T12:00:00Z`
    };
  });
}

(async () => {
  const originalFetch = global.fetch;
  const dailyUsage = new Map();
  const monthlyUsage = new Map();

  const fakePool = {
    forceDailyLimit: false,

    async query(sql) {
      if (sql.includes('CREATE TABLE')) return { rows: [] };
      throw new Error(`Requête inattendue sur le pool : ${sql}`);
    },

    async connect() {
      let dailySnapshot;
      let monthlySnapshot;

      return {
        async query(sql, params = []) {
          if (sql === 'BEGIN') {
            dailySnapshot = new Map(dailyUsage);
            monthlySnapshot = new Map(monthlyUsage);
            return { rows: [] };
          }

          if (sql === 'COMMIT') return { rows: [] };

          if (sql === 'ROLLBACK') {
            dailyUsage.clear();
            monthlyUsage.clear();

            for (const [key, value] of dailySnapshot || []) {
              dailyUsage.set(key, value);
            }

            for (const [key, value] of monthlySnapshot || []) {
              monthlyUsage.set(key, value);
            }

            return { rows: [] };
          }

          const isDaily = sql.includes('INSERT INTO sportapi_daily_usage');
          const isMonthly = sql.includes('INSERT INTO sportapi_monthly_usage');

          if (!isDaily && !isMonthly) {
            throw new Error(`Requête transactionnelle inattendue : ${sql}`);
          }

          const usage = isDaily ? dailyUsage : monthlyUsage;
          const [date, limit] = params;
          const count = usage.get(date) || 0;

          if (isDaily && fakePool.forceDailyLimit) {
            return { rows: [] };
          }

          if (count >= limit) return { rows: [] };

          usage.set(date, count + 1);
          return { rows: [{ request_count: count + 1 }] };
        },

        release() {}
      };
    }
  };

  try {
    await initializeSportApiQuota(fakePool);

    global.fetch = async (url) => {
      const teamId = String(url).endsWith('/teams/11') ? 11 : 22;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, results: historyFor(teamId) })
      };
    };
    const result = await analyzeSportApiMatches([{
      fixture: { id: 'test-fixture' },
      teams: {
        home: { id: 11, name: 'Alpha', logo: 'https://example.test/alpha.png' },
        away: { id: 22, name: 'Beta', logo: 'https://example.test/beta.png' }
      }
    }], { apiKey: 'test-key' });

    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].homeTeam.logo, 'https://example.test/alpha.png');
    assert.equal(result.matches[0].awayTeam.logo, 'https://example.test/beta.png');
    assert.equal(result.matches[0].stats.home.matches, 6);
    assert.equal(result.matches[0].stats.away.matches, 6);

    // Le contrat doit exposer le même état au niveau du match et du modèle.
    assert.equal(result.matches[0].ready, true);
    assert.equal(result.matches[0].sufficientData, true);
    assert.equal(result.matches[0].model.ready, true);
    assert.equal(result.matches[0].model.sufficientData, true);

    // Une panne réseau doit être signalée comme temporaire.
    global.fetch = async () => {
      throw new Error('Panne réseau simulée');
    };

    await assert.rejects(
      analyzeSportApiMatches([{
        fixture: { id: 'fixture-network-error' },
        teams: {
          home: { id: 811, name: 'Network Alpha' },
          away: { id: 822, name: 'Network Beta' }
        }
      }], { apiKey: 'test-key' }),
      error =>
        error.code === 'SPORTAPI_HISTORY_FETCH_FAILED' &&
        error.retryable === true
    );

    console.log('TEST PANNE HISTORIQUE ET NOUVELLE TENTATIVE : OK');

    // Un quota journalier refusé doit conserver son code spécifique.
    fakePool.forceDailyLimit = true;

    global.fetch = async () => {
      throw new Error('Le réseau ne doit pas être appelé si le quota est bloqué.');
    };

    await assert.rejects(
      analyzeSportApiMatches([{
        fixture: { id: 'fixture-quota-error' },
        teams: {
          home: { id: 911, name: 'Quota Alpha' },
          away: { id: 922, name: 'Quota Beta' }
        }
      }], { apiKey: 'test-key' }),
      error => error.code === 'SPORTAPI_DAILY_LIMIT'
    );

    fakePool.forceDailyLimit = false;

    console.log('TEST REFUS DU QUOTA JOURNALIER : OK');

    global.fetch = async (url) => {
      const teamId = String(url).endsWith('/teams/11') ? 11 : 22;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, results: historyFor(teamId) })
      };
    };

    // Des identifiants manquants doivent entraîner un refus explicite.
    const invalidResult = await analyzeSportApiMatches([{
      fixture: { id: 'fixture-missing-team-ids' },
      teams: {
        home: { name: 'Alpha' },
        away: { name: 'Beta' }
      }
    }], { apiKey: 'test-key' });

    assert.equal(invalidResult.matches[0].ready, false);
    assert.equal(invalidResult.matches[0].sufficientData, false);
    assert.equal(invalidResult.matches[0].model.ready, false);
    assert.equal(invalidResult.matches[0].model.sufficientData, false);


    // Vérifications directes de la normalisation des statuts et des scores.
    const makeFixture = (status, extra = {}) => ({
      id: 'fixture-status-test',
      date: '2026-10-16T12:00:00Z',
      status,
      home_team: 'Alpha',
      away_team: 'Beta',
      home_id: 11,
      away_id: 22,
      ...extra
    });

    const finished = normalizeFixture(makeFixture('PENS', {
      home_score: 2,
      away_score: 1
    }));
    assert.equal(finished.fixture.status.short, 'FT');
    assert.equal(finished.goals.home, 2);
    assert.equal(finished.goals.away, 1);
    assert.equal(finished.eligibility.finished, true);
    assert.equal(finished.eligibility.canAnalyze, false);

    const postponed = normalizeFixture(makeFixture('POSTPONED'));
    assert.equal(postponed.fixture.status.short, 'CANCELLED');
    assert.equal(postponed.eligibility.cancelled, true);
    assert.equal(postponed.eligibility.canAnalyze, false);

    const unknown = normalizeFixture(makeFixture('STATUS_INCONNU'));
    assert.equal(unknown.fixture.status.short, 'UNKNOWN');
    assert.equal(unknown.eligibility.canAnalyze, false);

    const invalidScore = normalizeFixture(makeFixture('FT', {
      home_score: '',
      away_score: 'invalide'
    }));
    assert.equal(invalidScore.goals.home, null);
    assert.equal(invalidScore.goals.away, null);

    console.log('TEST DIRECT NORMALISATION DES STATUTS : OK');

    console.log('TEST CONTRATS SPORTAPI.AI : OK');
    console.log('Historique formats matches/results/data : OK');
    console.log('Statut PENS, IDs et logos jusqu’au résultat d’analyse : OK');
  } finally {
    global.fetch = originalFetch;
  }
})().catch(error => {
  console.error('TEST CONTRATS SPORTAPI.AI : ÉCHEC', error);
  process.exitCode = 1;
});
