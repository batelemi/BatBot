'use strict';

const { validateBasketballHistory } = require('./basketball-history');
const { calculateBasketballTeamStats } = require('./basketball-team-stats');
const { analyzeBasketballHeadToHead } = require('./basketball-h2h');

const MIN_TEAM_MATCHES = 5;
const RECENT_MATCH_LIMIT = 10;
const MIN_PREDICTION_PROBABILITY = 0.62;
const MAX_H2H_WEIGHT = 0.20;

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function standardDeviation(values, fallback = 12) {
  if (values.length < 2) return fallback;
  const average = mean(values);
  const variance = values.reduce((sum, value) => sum + ((value - average) ** 2), 0) / (values.length - 1);
  return Math.sqrt(Math.max(variance, 0));
}

function normalCdf(value, standard) {
  const z = value / Math.max(standard, 1);
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return Math.min(0.999, Math.max(0.001, 0.5 * (1 + sign * erf)));
}

function uniqueHistory(matches) {
  const seen = new Set();
  return matches.filter(match => {
    if (!match.fixtureId) return true;
    if (seen.has(match.fixtureId)) return false;
    seen.add(match.fixtureId);
    return true;
  });
}

function getSplit(stats, side) {
  const split = stats[side];
  return split && split.matches >= 2 ? split : stats;
}

function roundTo(value, step) {
  return Math.round(value / step) * step;
}

function analyzeBasketballMatch({ game, homeGames, awayGames, headToHead = [] } = {}) {
  if (!game || typeof game !== 'object') throw new Error('Match Basketball obligatoire.');
  const gameId = String(game.id ?? '').trim();
  const homeId = String(game.home?.id ?? '').trim();
  const awayId = String(game.away?.id ?? '').trim();
  const homeName = String(game.home?.name ?? '').trim();
  const awayName = String(game.away?.name ?? '').trim();
  if (!/^[1-9]\d*$/.test(gameId) || !/^[1-9]\d*$/.test(homeId) || !/^[1-9]\d*$/.test(awayId) || homeId === awayId || !homeName || !awayName) {
    throw new Error('Identifiants ou équipes du match Basketball invalides.');
  }

  const homeHistory = uniqueHistory(validateBasketballHistory(homeGames, homeId)).slice(0, RECENT_MATCH_LIMIT);
  const awayHistory = uniqueHistory(validateBasketballHistory(awayGames, awayId)).slice(0, RECENT_MATCH_LIMIT);
  const h2h = analyzeBasketballHeadToHead(headToHead, homeId, awayId, 5);
  const dataQuality = {
    homeMatches: homeHistory.length,
    awayMatches: awayHistory.length,
    h2hMatches: h2h.matches,
    sufficient: homeHistory.length >= MIN_TEAM_MATCHES && awayHistory.length >= MIN_TEAM_MATCHES
  };

  if (!dataQuality.sufficient) {
    return {
      ok: false, status: 'INSUFFICIENT_DATA', gameId,
      teams: { home: homeName, away: awayName }, dataQuality,
      reason: `Historique insuffisant : ${MIN_TEAM_MATCHES} matchs terminés minimum par équipe sont nécessaires.`,
      prediction: null, candidates: []
    };
  }

  const homeStats = calculateBasketballTeamStats(homeHistory, RECENT_MATCH_LIMIT);
  const awayStats = calculateBasketballTeamStats(awayHistory, RECENT_MATCH_LIMIT);
  const homeVenue = getSplit(homeStats, 'home');
  const awayVenue = getSplit(awayStats, 'away');

  let expectedHomePoints = (homeVenue.averagePointsFor + awayVenue.averagePointsAgainst) / 2;
  let expectedAwayPoints = (awayVenue.averagePointsFor + homeVenue.averagePointsAgainst) / 2;

  // H2H is deliberately capped at 20% and is ignored with fewer than 3 meetings.
  const h2hWeight = h2h.matches >= 3 ? Math.min(MAX_H2H_WEIGHT, h2h.matches / 15) : 0;
  if (h2hWeight > 0) {
    expectedHomePoints = expectedHomePoints * (1 - h2hWeight) + h2h.team1.averagePointsFor * h2hWeight;
    expectedAwayPoints = expectedAwayPoints * (1 - h2hWeight) + h2h.team2.averagePointsFor * h2hWeight;
  }

  const expectedMargin = expectedHomePoints - expectedAwayPoints;
  const expectedTotal = expectedHomePoints + expectedAwayPoints;
  const homeMarginSamples = homeHistory.map(match => match.pointsFor - match.pointsAgainst);
  const awayMarginSamples = awayHistory.map(match => match.pointsFor - match.pointsAgainst);
  const homeTotalSamples = homeHistory.map(match => match.pointsFor + match.pointsAgainst);
  const awayTotalSamples = awayHistory.map(match => match.pointsFor + match.pointsAgainst);
  const marginSpread = Math.max(10, Math.sqrt((standardDeviation(homeMarginSamples, 14) ** 2 + standardDeviation(awayMarginSamples, 14) ** 2) / 2));
  const totalSpread = Math.max(12, Math.sqrt((standardDeviation(homeTotalSamples, 18) ** 2 + standardDeviation(awayTotalSamples, 18) ** 2) / 2));

  const homeWinProbability = normalCdf(expectedMargin, marginSpread);
  const awayWinProbability = 1 - homeWinProbability;
  const candidates = [];
  const addCandidate = candidate => {
    if (candidate.probability >= MIN_PREDICTION_PROBABILITY) candidates.push(candidate);
  };

  const homeSelection = homeWinProbability >= awayWinProbability;
  addCandidate({ market: 'MONEYLINE', selection: homeSelection ? `${homeName} gagne` : `${awayName} gagne`, outcome: homeSelection ? 'HOME_WIN' : 'AWAY_WIN', probability: Math.max(homeWinProbability, awayWinProbability) });

  // Internal model thresholds, not bookmaker lines.
  const totalLine = roundTo(expectedTotal - 10, 5);
  const overProbability = normalCdf(expectedTotal - totalLine, totalSpread);
  const underProbability = 1 - overProbability;
  const totalSelection = overProbability >= underProbability;
  addCandidate({ market: 'TOTAL_POINTS', line: totalLine, selection: totalSelection ? `Plus de ${totalLine} points` : `Moins de ${totalLine} points`, outcome: totalSelection ? 'OVER' : 'UNDER', probability: Math.max(overProbability, underProbability) });

  const handicapLine = Math.max(0, roundTo(Math.abs(expectedMargin) - 8, 5));
  const handicapProbability = normalCdf(Math.abs(expectedMargin), marginSpread);
  const handicapHome = expectedMargin >= 0;
  addCandidate({ market: 'HANDICAP', line: handicapLine, selection: handicapHome ? `${homeName} avec handicap -${handicapLine}` : `${awayName} avec handicap -${handicapLine}`, outcome: handicapHome ? 'HOME_HANDICAP' : 'AWAY_HANDICAP', probability: handicapProbability });

  candidates.sort((a, b) => b.probability - a.probability);
  const best = candidates[0] || null;
  const confidence = best && best.probability >= 0.72 && homeHistory.length >= 8 && awayHistory.length >= 8 ? 'MODÉRÉE' : 'PRUDENTE';

  return {
    ok: Boolean(best), status: best ? 'READY' : 'NO_QUALIFIED_MARKET', gameId,
    teams: { home: homeName, away: awayName }, dataQuality,
    model: 'BATBOT_BASKETBALL_MARKETS_V2',
    projection: {
      homePoints: Number(expectedHomePoints.toFixed(1)),
      awayPoints: Number(expectedAwayPoints.toFixed(1)),
      totalPoints: Number(expectedTotal.toFixed(1)),
      margin: Number(expectedMargin.toFixed(1))
    },
    probabilities: { homeWin: Number(homeWinProbability.toFixed(4)), awayWin: Number(awayWinProbability.toFixed(4)) },
    prediction: best ? { ...best, probability: Number(best.probability.toFixed(4)), confidence } : null,
    candidates: candidates.map(item => ({ ...item, probability: Number(item.probability.toFixed(4)) })),
    supportingData: {
      home: { matches: homeStats.matches, wins: homeStats.wins, losses: homeStats.losses, recentForm: homeStats.recent.form },
      away: { matches: awayStats.matches, wins: awayStats.wins, losses: awayStats.losses, recentForm: awayStats.recent.form },
      headToHeadMatches: h2h.matches,
      headToHeadWeight: Number(h2hWeight.toFixed(3)),
      modelThreshold: MIN_PREDICTION_PROBABILITY
    },
    disclaimer: 'Modèle statistique expérimental. Les probabilités et seuils internes ne sont pas calibrés par backtesting historique et ne constituent pas des cotes bookmaker.'
  };
}

module.exports = { analyzeBasketballMatch, MIN_TEAM_MATCHES, RECENT_MATCH_LIMIT, MIN_PREDICTION_PROBABILITY };
