'use strict';

const assert = require('node:assert/strict');
const { validateBasketballHistory } = require('./basketball-history');

const matches = [
  {
    id: 1,
    status: 'FT',
    start: '2026-12-20T20:00:00Z',
    home: { id: 10, score: 95 },
    away: { id: 20, score: 88 }
  },
  {
    id: 2,
    status: 'AOT',
    start: '2026-12-22T20:00:00Z',
    home: { id: 20, score: 101 },
    away: { id: 10, score: 105 }
  },
  {
    id: 3,
    status: 'NS',
    start: '2026-12-25T20:00:00Z',
    home: { id: 10, score: null },
    away: { id: 20, score: null }
  },
  {
    id: 4,
    status: 'FT',
    start: '2026-12-23T20:00:00Z',
    home: { id: 10, score: 90 },
    away: { id: 20, score: null }
  },
  {
    id: 5,
    status: 'FT',
    start: '2026-12-24T20:00:00Z',
    home: { id: 30, score: 80 },
    away: { id: 40, score: 75 }
  },
  {
    id: 6,
    status: 'POST',
    start: '2026-12-26T20:00:00Z',
    home: { id: 10, score: 0 },
    away: { id: 20, score: 0 }
  }
];

const history = validateBasketballHistory(matches, 10);

assert.equal(history.length, 2);
assert.deepEqual(history.map(match => match.fixtureId), ['2', '1']);

assert.equal(history[0].side, 'away');
assert.equal(history[0].pointsFor, 105);
assert.equal(history[0].pointsAgainst, 101);

assert.equal(history[1].side, 'home');
assert.equal(history[1].pointsFor, 95);
assert.equal(history[1].pointsAgainst, 88);

assert.equal(history[0].status, 'AOT');
assert.equal(history[1].status, 'FT');

assert.throws(
  () => validateBasketballHistory(matches, '../10'),
  /Identifiant équipe invalide/
);

console.log('OK : statuts FT et AOT acceptés.');
console.log('OK : matchs non terminés ou reportés rejetés.');
console.log('OK : scores incomplets rejetés.');
console.log('OK : identification domicile/extérieur validée.');
console.log('OK : historique trié du plus récent au plus ancien.');
console.log('TOUS LES TESTS DE L’HISTORIQUE BASKETBALL SONT RÉUSSIS.');
