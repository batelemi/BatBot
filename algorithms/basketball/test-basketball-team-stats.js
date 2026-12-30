'use strict';

const assert = require('node:assert/strict');
const { calculateBasketballTeamStats } = require('./basketball-team-stats');

const history = [
  { side: 'home', status: 'FT', pointsFor: 100, pointsAgainst: 90 },
  { side: 'away', status: 'FT', pointsFor: 80, pointsAgainst: 85 },
  { side: 'home', status: 'AOT', pointsFor: 110, pointsAgainst: 105 },
  { side: 'away', status: 'FT', pointsFor: 95, pointsAgainst: 90 },
  { side: 'home', status: 'FT', pointsFor: 88, pointsAgainst: 92 },
  { side: 'away', status: 'FT', pointsFor: 105, pointsAgainst: 100 }
];

const stats = calculateBasketballTeamStats(history, 3);

assert.equal(stats.matches, 6);
assert.equal(stats.wins, 4);
assert.equal(stats.losses, 2);
assert.equal(stats.averagePointsFor, 96.33333333333333);
assert.equal(stats.averagePointsAgainst, 93.66666666666667);
assert.equal(stats.winRate, 4 / 6);

assert.equal(stats.home.matches, 3);
assert.equal(stats.home.wins, 2);
assert.equal(stats.away.matches, 3);
assert.equal(stats.away.wins, 2);

assert.equal(stats.recent.matches, 3);
assert.equal(stats.recent.wins, 2);
assert.equal(stats.recent.losses, 1);
assert.deepEqual(stats.recent.form, ['W', 'L', 'W']);

assert.throws(
  () => calculateBasketballTeamStats(null),
  /Historique Basketball invalide/
);

assert.throws(
  () => calculateBasketballTeamStats(history, 0),
  /Limite de matchs récents invalide/
);

console.log('OK : victoires et défaites calculées.');
console.log('OK : moyennes de points vérifiées.');
console.log('OK : performances domicile et extérieur vérifiées.');
console.log('OK : forme récente vérifiée.');
console.log('OK : paramètres invalides rejetés.');
console.log('TOUS LES TESTS DES STATISTIQUES BASKETBALL SONT RÉUSSIS.');
