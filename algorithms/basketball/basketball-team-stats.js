'use strict';

function calculateBasketballTeamStats(history, recentLimit = 10) {
  if (!Array.isArray(history)) {
    throw new Error('Historique Basketball invalide.');
  }

  if (!Number.isSafeInteger(recentLimit) || recentLimit < 1 || recentLimit > 200) {
    throw new Error('Limite de matchs récents invalide.');
  }

  const matches = history.filter(match =>
    match &&
    ['home', 'away'].includes(match.side) &&
    ['FT', 'AOT'].includes(match.status) &&
    Number.isFinite(match.pointsFor) &&
    Number.isFinite(match.pointsAgainst) &&
    match.pointsFor >= 0 &&
    match.pointsAgainst >= 0
  );

  const createSplit = () => ({
    matches: 0,
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    averagePointsFor: 0,
    averagePointsAgainst: 0,
    averagePointDifference: 0
  });

  const stats = {
    matches: matches.length,
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    averagePointsFor: 0,
    averagePointsAgainst: 0,
    averagePointDifference: 0,
    winRate: 0,
    home: createSplit(),
    away: createSplit(),
    recent: {
      matches: 0,
      wins: 0,
      losses: 0,
      form: [],
      averagePointsFor: 0,
      averagePointsAgainst: 0
    }
  };

  function updateSplit(split, match) {
    split.matches++;
    split.pointsFor += match.pointsFor;
    split.pointsAgainst += match.pointsAgainst;

    if (match.pointsFor > match.pointsAgainst) {
      split.wins++;
    } else if (match.pointsFor < match.pointsAgainst) {
      split.losses++;
    }
  }

  for (const match of matches) {
    stats.pointsFor += match.pointsFor;
    stats.pointsAgainst += match.pointsAgainst;

    if (match.pointsFor > match.pointsAgainst) {
      stats.wins++;
    } else if (match.pointsFor < match.pointsAgainst) {
      stats.losses++;
    }

    updateSplit(match.side === 'home' ? stats.home : stats.away, match);
  }

  function finalizeSplit(split) {
    if (!split.matches) return split;

    split.averagePointsFor = split.pointsFor / split.matches;
    split.averagePointsAgainst = split.pointsAgainst / split.matches;
    split.averagePointDifference =
      (split.pointsFor - split.pointsAgainst) / split.matches;

    return split;
  }

  if (stats.matches) {
    stats.averagePointsFor = stats.pointsFor / stats.matches;
    stats.averagePointsAgainst = stats.pointsAgainst / stats.matches;
    stats.averagePointDifference =
      (stats.pointsFor - stats.pointsAgainst) / stats.matches;
    stats.winRate = stats.wins / stats.matches;
  }

  finalizeSplit(stats.home);
  finalizeSplit(stats.away);

  const recentMatches = matches.slice(0, recentLimit);

  stats.recent.matches = recentMatches.length;

  for (const match of recentMatches) {
    const won = match.pointsFor > match.pointsAgainst;
    const lost = match.pointsFor < match.pointsAgainst;

    if (won) stats.recent.wins++;
    if (lost) stats.recent.losses++;

    stats.recent.form.push(won ? 'W' : lost ? 'L' : 'D');
    stats.recent.averagePointsFor += match.pointsFor;
    stats.recent.averagePointsAgainst += match.pointsAgainst;
  }

  if (stats.recent.matches) {
    stats.recent.averagePointsFor /= stats.recent.matches;
    stats.recent.averagePointsAgainst /= stats.recent.matches;
  }

  return stats;
}

module.exports = {
  calculateBasketballTeamStats
};
