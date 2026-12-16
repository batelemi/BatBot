'use strict';

const assert = require('assert');
const { calculateOdds } = require('./odds-engine');
const { makeModel } = require('./sportapi-odds-service');

const team = {
  matches: 10,
  goalsFor: 15,
  goalsAgainst: 10,
  homeMatches: 5,
  homeGoalsFor: 9,
  homeGoalsAgainst: 4,
  awayMatches: 5,
  awayGoalsFor: 6,
  awayGoalsAgainst: 6
};

const odds = calculateOdds({
  home: team,
  away: team
});

assert.strictEqual(odds.sufficientData, true, 'Données Poisson insuffisantes.');

const model = makeModel(
  odds,
  team,
  team,
  'Alpha FC',
  'Beta FC'
);

assert.strictEqual(model.ready, true);
assert.strictEqual(model.sufficientData, true);
assert.ok(Array.isArray(model.options));
assert.strictEqual(model.probabilities.length, 3);

const expectedCodes = [
  '1', 'X', '2',
  '1X', 'X2', '12',
  'OVER05', 'UNDER05',
  'OVER15', 'UNDER15',
  'OVER25', 'UNDER25',
  'OVER35', 'UNDER35',
  'OVER45', 'UNDER45',
  'OVER55', 'UNDER55',
  'OVER65', 'UNDER65',
  'HOME_OVER05', 'HOME_UNDER05',
  'HOME_OVER15', 'HOME_UNDER15',
  'HOME_OVER25', 'HOME_UNDER25',
  'HOME_OVER35', 'HOME_UNDER35',
  'AWAY_OVER05', 'AWAY_UNDER05',
  'AWAY_OVER15', 'AWAY_UNDER15',
  'AWAY_OVER25', 'AWAY_UNDER25',
  'AWAY_OVER35', 'AWAY_UNDER35',
  'BTTS_YES', 'BTTS_NO',
  'GOAL_RANGE_0_1',
  'GOAL_RANGE_2_3',
  'GOAL_RANGE_4_'
];

for (const code of expectedCodes) {
  assert.ok(
    model.options.some(option => option.code === code),
    `Marché manquant : ${code}`
  );
}

const exactScores = model.options.filter(option =>
  option.group === 'exact-score'
);

assert.strictEqual(exactScores.length, 5, 'Il faut exactement cinq scores exacts.');

for (const option of model.options) {
  assert.ok(
    Number.isFinite(option.probability) &&
    option.probability >= 0 &&
    option.probability <= 100,
    `Probabilité invalide : ${option.code}`
  );

  const expectedOdds = option.probability > 0
    ? Number((100 / option.probability).toFixed(2))
    : null;

  assert.strictEqual(
    option.theoreticalOdds,
    expectedOdds,
    `Cote théorique incorrecte : ${option.code}`
  );
}

for (const option of exactScores) {
  assert.match(option.code, /^SCORE_\d+_\d+$/);
  assert.match(option.name, /^Score exact \d+-\d+$/);
}

assert.ok(
  model.options.length >= expectedCodes.length + 5,
  `Nombre d'options inattendu : ${model.options.length}`
);

if (model.recommendationCode) {
  const recommendation = model.options.find(
    option => option.code === model.recommendationCode
  );

  assert.ok(recommendation, 'Recommandation absente des options.');
  assert.ok(
    recommendation.theoreticalOdds >= 1.20,
    'Cote théorique inférieure au minimum autorisé.'
  );
  assert.ok(
    Number.isFinite(recommendation.probability) &&
    recommendation.probability > 0 &&
    recommendation.probability <= (100 / 1.20),
    'Probabilité incompatible avec la cote minimale.'
  );

  assert.ok(
    ['result', 'double', 'goals', 'home-goals', 'away-goals', 'btts', 'extended']
      .includes(recommendation.group),
    'Groupe de recommandation non autorisé.'
  );
} else {
  assert.strictEqual(
    model.recommendation,
    'Aucun marché suffisamment fiable'
  );
}

const insufficient = makeModel(
  { sufficientData: false, reason: 'Test données insuffisantes' },
  team,
  team,
  'Alpha FC',
  'Beta FC'
);

assert.strictEqual(insufficient.ready, false);
assert.strictEqual(insufficient.sufficientData, false);
assert.deepStrictEqual(insufficient.options, []);
assert.strictEqual(insufficient.recommendationCode, null);

console.log('==========================================');
console.log('TEST DES MARCHÉS DYNAMIQUES POISSON V3');
console.log('==========================================');
console.log(`Options générées : ${model.options.length}`);
console.log(`Marchés obligatoires : ${expectedCodes.length}/${expectedCodes.length}`);
console.log(`Scores exacts : ${exactScores.length}/5`);
console.log(`Recommandation : ${model.recommendationCode || 'Aucune'}`);
console.log('Probabilités et cotes théoriques : OK');
console.log('Données insuffisantes : OK');
console.log('==========================================');
console.log('TEST DES MARCHÉS DYNAMIQUES : OK');
