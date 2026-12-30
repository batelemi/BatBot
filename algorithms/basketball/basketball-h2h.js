'use strict';

function analyzeBasketballHeadToHead(matches, team1Id, team2Id, recentLimit = 10) {
  const firstId = String(team1Id ?? '').trim();
  const secondId = String(team2Id ?? '').trim();

  if (!/^[1-9]\d*$/.test(firstId) || !/^[1-9]\d*$/.test(secondId)) {
    throw new Error('Identifiant équipe invalide.');
  }

  if (firstId === secondId) {
    throw new Error('Les deux équipes doivent être différentes.');
  }

  if (!Number.isSafeInteger(recentLimit) || recentLimit < 1 || recentLimit > 100) {
    throw new Error('Limite H2H invalide.');
  }

  const valid = [];

  for (const match of Array.isArray(matches) ? matches : []) {
    if (!match || typeof match !== 'object' || Array.isArray(match)) continue;

    const status = String(match.status?.short || match.status || '')
      .trim()
      .toUpperCase();

    if (!['FT', 'AOT'].includes(status)) continue;

    const homeId = match.home?.id ?? match.home_id;
    const awayId = match.away?.id ?? match.away_id;

    if (homeId == null || awayId == null) continue;

    const home = String(homeId);
    const away = String(awayId);

    if (!(
      (home === firstId && away === secondId) ||
      (home === secondId && away === firstId)
    )) continue;

    const homeScore = match.home?.score ?? match.home_score;
    const awayScore = match.away?.score ?? match.away_score;

    const validScore = value =>
      value !== null &&
      value !== undefined &&
      value !== '' &&
      Number.isFinite(Number(value)) &&
      Number(value) >= 0;

    if (!validScore(homeScore) || !validScore(awayScore)) continue;

    const date = Date.parse(match.start || match.date || match.datetime || '');

    valid.push({
      fixtureId: match.id == null ? null : String(match.id),
      status,
      homeId: home,
      awayId: away,
      homeScore: Number(homeScore),
      awayScore: Number(awayScore),
      date: Number.isFinite(date) ? date : 0
    });
  }

  valid.sort((a, b) => b.date - a.date);

  const createTeamStats = () => ({
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    homeMatches: 0,
    homeWins: 0,
    awayMatches: 0,
    awayWins: 0
  });

  const stats = {
    matches: valid.length,
    team1: createTeamStats(),
    team2: createTeamStats(),
    recent: [],
    averageTotalPoints: 0
  };

  for (const match of valid) {
    const firstIsHome = match.homeId === firstId;

    const firstScore = firstIsHome ? match.homeScore : match.awayScore;
    const secondScore = firstIsHome ? match.awayScore : match.homeScore;

    const first = stats.team1;
    const second = stats.team2;

    first.pointsFor += firstScore;
    first.pointsAgainst += secondScore;
    second.pointsFor += secondScore;
    second.pointsAgainst += firstScore;

    if (firstScore > secondScore) {
      first.wins++;
      second.losses++;
      if (firstIsHome) first.homeWins++;
      else first.awayWins++;
    } else if (secondScore > firstScore) {
      second.wins++;
      first.losses++;
      if (firstIsHome) second.awayWins++;
      else second.homeWins++;
    }

    if (firstIsHome) {
      first.homeMatches++;
      second.awayMatches++;
    } else {
      second.homeMatches++;
      first.awayMatches++;
    }

    stats.averageTotalPoints += firstScore + secondScore;
  }

  if (stats.matches) {
    stats.team1.averagePointsFor = stats.team1.pointsFor / stats.matches;
    stats.team1.averagePointsAgainst = stats.team1.pointsAgainst / stats.matches;
    stats.team2.averagePointsFor = stats.team2.pointsFor / stats.matches;
    stats.team2.averagePointsAgainst = stats.team2.pointsAgainst / stats.matches;
    stats.averageTotalPoints /= stats.matches;
  }

  stats.recent = valid.slice(0, recentLimit).map(match => ({
    fixtureId: match.fixtureId,
    status: match.status,
    date: match.date,
    homeId: match.homeId,
    awayId: match.awayId,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    winnerId: match.homeScore > match.awayScore
      ? match.homeId
      : match.awayScore > match.homeScore
        ? match.awayId
        : null
  }));

  return stats;
}

module.exports = {
  analyzeBasketballHeadToHead
};
