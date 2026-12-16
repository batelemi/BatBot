'use strict';

const assert = require('node:assert/strict');
const { calculateOdds } = require('./odds-engine');

function makeHistory(prefix, side) {
  return Array.from({ length: 5 }, (_, index) => ({
    fixtureId: `${prefix}${index + 1}`,
    side,
    homeScore: 2,
    awayScore: 1,
    fixture: {
      ht_home: 1,
      ht_away: 0,
      home_score: 2,
      away_score: 1
    },
    statistics: {
      home: {
        shots: 12,
        shots_on_target: 5,
                                              shots_off_target: 7,
                    pass_accuracy: 82,
                    tackle_success: 75,
        fouls: 10,
        total_passes: 400,
        tackles: 15,
        saves: 2,
        yellow_cards: 1
      },
      away: {
        shots: 8,
        shots_on_target: 3,
                                              shots_off_target: 5,
                    pass_accuracy: 78,
                    tackle_success: 70,
        fouls: 14,
        total_passes: 300,
        tackles: 18,
        saves: 4,
        yellow_cards: 2
      }
    },
    events: [
      { event_type: 'goal', team_side: 'home', minute: '25' },
      { event_type: 'yellow_card', team_side: 'away', minute: '42' }
      ,{ event_type: 'assist', team_side: 'home', minute: '25' }
      ,{ event_type: 'red_card', team_side: 'away', minute: '78' }
    ],
    availability: {
      fixture: true,
      statistics: true,
      events: true
    }
  }));
}

const baseTeam = {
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

const home = {
  ...baseTeam,
  historicalDetails: makeHistory('H', 'home')
};

const away = {
  ...baseTeam,
  historicalDetails: makeHistory('A', 'away')
};

const result = calculateOdds({ home, away });

assert.equal(result.sufficientData, true);
assert.ok(result.markets, 'Les marchés existants doivent rester disponibles.');
assert.ok(result.extendedMarkets, 'Les nouveaux marchés doivent être retournés séparément.');
assert.ok(result.extendedMarkets.shotsOffTarget, 'Marché des tirs non cadrés absent.');
assert.ok(result.extendedMarkets.passAccuracy, 'Marché de précision des passes absent.');
assert.ok(result.extendedMarkets.tackleSuccess, 'Marché de réussite des tacles absent.');
assert.ok(result.extendedMarkets.eventGoals, 'Marché des buts issus des événements absent.');
assert.ok(result.extendedMarkets.assists, 'Marché des passes décisives absent.');
assert.ok(result.extendedMarkets.redCards, 'Marché des cartons rouges absent.');



for (const market of Object.values(result.extendedMarkets)) {
  if (market && typeof market === 'object' && 'probability' in market) {
    assert.ok(Number.isFinite(market.probability));
    assert.ok(market.probability >= 0 && market.probability <= 100);
    assert.ok(Number.isFinite(market.theoreticalOdds) || market.theoreticalOdds === null);
  }
}

const noDetails = calculateOdds({
  home: { ...baseTeam, historicalDetails: [] },
  away: { ...baseTeam, historicalDetails: [] }
});

assert.equal(noDetails.sufficientData, true);
assert.deepEqual(noDetails.markets, result.markets);
assert.ok(
  !noDetails.extendedMarkets ||
  Object.keys(noDetails.extendedMarkets).length === 0,
  'Aucun nouveau marché ne doit être inventé sans détails historiques.'
);

console.log('TEST NOUVEAUX MARCHÉS POISSON V3 : OK');
console.log('Historique détaillé et validation des probabilités : OK');
console.log('Absence de données : aucun marché supplémentaire artificiel.');
