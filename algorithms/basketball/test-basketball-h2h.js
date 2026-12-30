'use strict';

const assert = require('node:assert/strict');
const { analyzeBasketballHeadToHead } = require('./basketball-h2h');

const matches = [
  {
    id: 1,
    status: 'FT',
    start: '2026-12-20T20:00:00Z',
    home: { id: 10, score: 100 },
    away: { id: 20, score: 90 }
  },
  {
    id: 2,
    status: 'AOT',
    start: '2026-12-22T20:00:00Z',
    home: { id: 20, score: 105 },
    away: { id: 10, score: 110 }
  },
  {
    id: 3,
    status: 'FT',
    start: '2026-12-24T20:00:00Z',
    home: { id: 10, score: 95 },
    away: { id: 20, score: 100 }
  },
  {
    id: 4,
    status: 'NS',
    start: '2026-12-26T20:00:00Z',
    home: { id: 10, score: null },
    away: { id: 20, score: null }
  },
  {
    id: 5,
    status: 'FT',
    start: '2026-12-25T20:00:00Z',
    home: { id: 10, score: 90 },
    away: { id: 30, score: 80 }
  }
];

const result = analyzeBasketballHeadToHead(matches, 10, 20, 2);

assert.equal(result.matches, 3);
assert.equal(result.team1.wins, 2);
assert.equal(result.team1.losses, 1);
assert.equal(result.team2.wins, 1);
assert.equal(result.team2.losses, 2);

assert.equal(result.team1.pointsFor, 305);
assert.equal(result.team1.pointsAgainst, 295);
assert.equal(result.team2.pointsFor, 295);
assert.equal(result.team2.pointsAgainst, 305);

assert.equal(result.team1.homeMatches, 2);
assert.equal(result.team1.awayMatches, 1);
assert.equal(result.team1.homeWins, 1);
assert.equal(result.team2.awayWins, 1);

assert.deepEqual(
  result.recent.map(match => match.fixtureId),
  ['3', '2']
);

assert.equal(result.recent[0].winnerId, '20');
assert.equal(result.recent[1].winnerId, '10');

assert.throws(
  () => analyzeBasketballHeadToHead(matches, 10, 10),
  /équipes doivent être différentes/
);

assert.throws(
  () => analyzeBasketballHeadToHead(matches, '../10', 20),
  /Identifiant équipe invalide/
);

console.log('OK : confrontations directes filtrées.');
console.log('OK : victoires et défaites des deux équipes.');
console.log('OK : scores et moyennes calculés.');
console.log('OK : inversion domicile/extérieur gérée.');
console.log('OK : confrontations récentes triées.');
console.log('OK : identifiants invalides rejetés.');
console.log('TOUS LES TESTS H2H BASKETBALL SONT RÉUSSIS.');
