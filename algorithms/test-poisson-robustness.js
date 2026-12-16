const assert = require('assert');
const { calculateOdds, calculateExpectedGoals } = require('./odds-engine');
const { makeModel } = require('./sportapi-odds-service');

function team({
  matches = 20,
  goalsFor,
  goalsAgainst,
  homeMatches = 10,
  homeGoalsFor,
  homeGoalsAgainst,
  awayMatches = 10,
  awayGoalsFor,
  awayGoalsAgainst
}) {
  return {
    matches,
    goalsFor,
    goalsAgainst,
    homeMatches,
    homeGoalsFor,
    homeGoalsAgainst,
    awayMatches,
    awayGoalsFor,
    awayGoalsAgainst
  };
}

const scenarios = [
  {
    name: 'Équipe domicile nettement supérieure',
    home: team({
      goalsFor: 40, goalsAgainst: 15,
      homeGoalsFor: 25, homeGoalsAgainst: 6,
      awayGoalsFor: 15, awayGoalsAgainst: 9
    }),
    away: team({
      goalsFor: 18, goalsAgainst: 35,
      homeGoalsFor: 12, homeGoalsAgainst: 15,
      awayGoalsFor: 6, awayGoalsAgainst: 20
    })
  },
  {
    name: 'Deux équipes équilibrées',
    home: team({
      goalsFor: 25, goalsAgainst: 22,
      homeGoalsFor: 14, homeGoalsAgainst: 10,
      awayGoalsFor: 11, awayGoalsAgainst: 12
    }),
    away: team({
      goalsFor: 24, goalsAgainst: 23,
      homeGoalsFor: 13, homeGoalsAgainst: 11,
      awayGoalsFor: 11, awayGoalsAgainst: 12
    })
  },
  {
    name: 'Match à faible production offensive',
    home: team({
      goalsFor: 12, goalsAgainst: 15,
      homeGoalsFor: 7, homeGoalsAgainst: 6,
      awayGoalsFor: 5, awayGoalsAgainst: 9
    }),
    away: team({
      goalsFor: 10, goalsAgainst: 14,
      homeGoalsFor: 6, homeGoalsAgainst: 7,
      awayGoalsFor: 4, awayGoalsAgainst: 7
    })
  },
  {
    name: 'Match à forte production offensive',
    home: team({
      goalsFor: 45, goalsAgainst: 30,
      homeGoalsFor: 28, homeGoalsAgainst: 14,
      awayGoalsFor: 17, awayGoalsAgainst: 16
    }),
    away: team({
      goalsFor: 42, goalsAgainst: 32,
      homeGoalsFor: 25, homeGoalsAgainst: 15,
      awayGoalsFor: 17, awayGoalsAgainst: 17
    })
  }
];

for (const scenario of scenarios) {
  const expected = calculateExpectedGoals(scenario.home, scenario.away);
  const odds = calculateOdds({
    home: scenario.home,
    away: scenario.away
  });
  const model = makeModel(
    odds,
    scenario.home,
    scenario.away,
    'Équipe domicile',
    'Équipe extérieure'
  );

  assert.strictEqual(expected.sufficientData, true);
  assert(Number.isFinite(expected.homeExpected));
  assert(Number.isFinite(expected.awayExpected));
  assert(expected.homeExpected > 0);
  assert(expected.awayExpected > 0);

  assert(Math.abs(odds.probabilityCheck - 1) < 0.000001);
  assert.strictEqual(model.ready, true);
  assert(Array.isArray(model.options));
  assert(model.options.length > 0);

  const recommendation = model.recommendationCode
    ? model.options.find(item => item.code === model.recommendationCode)
    : null;

  if (model.recommendationCode) {
    assert(recommendation, 'Marché recommandé introuvable dans les options');
    assert(Number.isFinite(recommendation.probability));
    assert(recommendation.probability >= 60);
    assert(recommendation.probability <= 85);
  }

  console.log('\n' + scenario.name);
  console.log(
    'Buts attendus :',
    expected.homeExpected.toFixed(2),
    '-',
    expected.awayExpected.toFixed(2)
  );
  console.log(
    '1X2 :',
    odds.oneXTwo.home.probability.toFixed(2),
    '% /',
    odds.oneXTwo.draw.probability.toFixed(2),
    '% /',
    odds.oneXTwo.away.probability.toFixed(2),
    '%'
  );
  console.log('Marchés générés :', model.options.length);
  console.log(
    'Recommandation :',
    recommendation
      ? `${recommendation.code} (${recommendation.probability} %)`
      : 'Aucune'
  );
}

console.log('\nTEST DE ROBUSTESSE POISSON : OK');
