'use strict';

const assert = require('node:assert/strict');
const { settleBasketballPick } = require('./basketball-settlement');

function pick(market, outcome, line = null) {
  return {
    gameId: '123',
    prediction: { market, outcome, line }
  };
}

function game(status, homeScore, awayScore) {
  return {
    id: '123',
    status,
    home: { score: homeScore },
    away: { score: awayScore }
  };
}

// Protections : identifiants et lignes invalides
assert.throws(
  () => settleBasketballPick(
    pick('MONEYLINE', 'HOME_WIN'),
    { ...game('FT', 100, 90), id: '999' }
  ),
  /Identifiants/
);

assert.throws(
  () => settleBasketballPick(
    pick('TOTAL_POINTS', 'OVER', null),
    game('FT', 100, 90)
  ),
  /Ligne/
);

assert.throws(
  () => settleBasketballPick(
    pick('HANDICAP', 'HOME_HANDICAP', null),
    game('FT', 100, 90)
  ),
  /Ligne/
);

// MONEYLINE
assert.equal(settleBasketballPick(pick('MONEYLINE', 'HOME_WIN'), game('FT', 100, 90)).status, 'WON');
assert.equal(settleBasketballPick(pick('MONEYLINE', 'HOME_WIN'), game('FT', 90, 100)).status, 'LOST');

// TOTAL_POINTS
assert.equal(settleBasketballPick(pick('TOTAL_POINTS', 'OVER', 180), game('FT', 100, 90)).status, 'WON');
assert.equal(settleBasketballPick(pick('TOTAL_POINTS', 'UNDER', 180), game('FT', 100, 90)).status, 'LOST');
assert.equal(settleBasketballPick(pick('TOTAL_POINTS', 'OVER', 190), game('FT', 100, 90)).status, 'VOID');

// HANDICAP
assert.equal(settleBasketballPick(pick('HANDICAP', 'HOME_HANDICAP', 5), game('FT', 110, 100)).status, 'WON');
assert.equal(settleBasketballPick(pick('HANDICAP', 'HOME_HANDICAP', 5), game('FT', 104, 100)).status, 'LOST');
assert.equal(settleBasketballPick(pick('HANDICAP', 'HOME_HANDICAP', 5), game('FT', 105, 100)).status, 'VOID');

// Statuts des matchs
assert.equal(settleBasketballPick(pick('MONEYLINE', 'HOME_WIN'), game('POST', null, null)).status, 'POSTPONED');
assert.equal(settleBasketballPick(pick('MONEYLINE', 'HOME_WIN'), game('CANC', null, null)).status, 'CANCELLED');
assert.equal(settleBasketballPick(pick('MONEYLINE', 'HOME_WIN'), game('Q4', 90, 85)).status, 'PENDING');
assert.equal(settleBasketballPick(pick('MONEYLINE', 'HOME_WIN'), game('FT', null, 85)).status, 'PENDING');

console.log('OK : MONEYLINE.');
console.log('OK : TOTAL_POINTS.');
console.log('OK : HANDICAP.');
console.log('OK : égalités remboursées.');
console.log('OK : matchs reportés et annulés.');
console.log('OK : scores incomplets et matchs en cours non réglés.');
console.log('TOUS LES TESTS DU RÈGLEMENT BASKETBALL SONT RÉUSSIS.');
