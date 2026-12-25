'use strict';

const assert = require('node:assert/strict');

const {
  selectPremiumMarket,
  evaluatePremiumStatisticalPick
} = require('./premium-daily-publications');

// TEST 1 : sélection du marché avec la meilleure probabilité admissible.
{
  const options = [
    { code: 'A', name: 'Marché A', probability: 50 },
    { code: 'B', name: 'Marché B', probability: 62.5 },
    { code: 'C', name: 'Marché C', probability: 40 },
    { code: 'D', name: 'Marché D', probability: 70 },
    { code: 'E', name: 'Marché E', probability: 30 }
  ];

  const selected = selectPremiumMarket(options);

  assert.equal(selected.code, 'D');
  assert.ok(Math.abs(selected.theoreticalOdds - (100 / 70)) < 0.000001);
  assert.equal(selected.displayedTheoreticalOdds, 1.43);
}

// TEST 2 : les cotes théoriques ne sont plus filtrées.
{
  const options = [
    { code: 'LOW', probability: 70 },
    { code: 'HIGH', probability: 30 }
  ];

  const selected = selectPremiumMarket(options);

  assert.equal(selected.code, 'LOW');
  assert.ok(selected.theoreticalOdds < 1.50);
  assert.equal(selected.displayedTheoreticalOdds, 1.43);
  assert.equal(selectPremiumMarket(null), null);

  const highOdds = selectPremiumMarket([
    { code: 'HIGH_ODDS', probability: 30 }
  ]);

  assert.equal(highOdds.code, 'HIGH_ODDS');
  assert.ok(highOdds.theoreticalOdds > 3.00);
}

// TEST 3 : rejet des probabilités invalides.
{
  const options = [
    { code: 'ZERO', probability: 0 },
    { code: 'NEGATIVE', probability: -10 },
    { code: 'INVALID', probability: 'abc' },
    { code: 'OVER100', probability: 110 }
  ];

  assert.equal(selectPremiumMarket(options), null);
}

// TEST 4 : validation d'un marché de buts en première période.
{
  const details = {
    fixture: {
      ht_home: 1,
      ht_away: 1,
      home_score: 2,
      away_score: 1
    }
  };

  assert.equal(
    evaluatePremiumStatisticalPick('FIRSTHALFGOALS_OVER10', details),
    true
  );

  assert.equal(
    evaluatePremiumStatisticalPick('FIRSTHALFGOALS_UNDER20', details),
    false
  );
}

// TEST 5 : validation d'un marché basé sur les événements.
{
  const details = {
    availability: { events: true },
    events: [
      { event_type: 'goal' },
      { event_type: 'assist' },
      { event_type: 'goal' },
      { event_type: 'yellow_card' }
    ]
  };

  assert.equal(
    evaluatePremiumStatisticalPick('EVENTGOALS_OVER10', details),
    true
  );

  assert.equal(
    evaluatePremiumStatisticalPick('ASSISTS_OVER10', details),
    false
  );
}

// TEST 6 : absence de données statistiques = résultat indéterminé.
{
  const details = {
    availability: { statistics: false }
  };

  assert.equal(
    evaluatePremiumStatisticalPick('SHOTS_OVER100', details),
    null
  );
}

console.log('TEST PREMIUM : sélection des marchés : OK');
console.log('TEST PREMIUM : absence de filtre sur les cotes : OK');
console.log('TEST PREMIUM : probabilités invalides : OK');
console.log('TEST PREMIUM : buts première période : OK');
console.log('TEST PREMIUM : événements du match : OK');
console.log('TEST PREMIUM : données statistiques indisponibles : OK');
console.log('TOUS LES TESTS PREMIUM SONT RÉUSSIS.');
