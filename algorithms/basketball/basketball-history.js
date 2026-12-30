'use strict';

function validateBasketballHistory(matches, teamId) {
  const targetId = String(teamId ?? '').trim();

  if (!/^[1-9]\d*$/.test(targetId)) {
    throw new Error('Identifiant équipe invalide.');
  }

  const valid = [];

  for (const match of Array.isArray(matches) ? matches : []) {
    if (!match || typeof match !== 'object' || Array.isArray(match)) continue;

    const status = String(match.status?.short || match.status || '')
      .trim()
      .toUpperCase();

    if (!['FT', 'AOT'].includes(status)) continue;

    const homeScore = match.home?.score ?? match.home_score;
    const awayScore = match.away?.score ?? match.away_score;

    const isValidScore = value =>
      value !== null &&
      value !== undefined &&
      value !== '' &&
      Number.isFinite(Number(value)) &&
      Number(value) >= 0;

    if (!isValidScore(homeScore) || !isValidScore(awayScore)) continue;

    const homeId = match.home?.id ?? match.home_id;
    const awayId = match.away?.id ?? match.away_id;

    let side = null;

    if (homeId != null || awayId != null) {
      if (String(homeId) === targetId) side = 'home';
      else if (String(awayId) === targetId) side = 'away';
      else continue;
    } else {
      continue;
    }

    const dateValue = match.start || match.date || match.datetime;
    const timestamp = Date.parse(dateValue || '');

    valid.push({
      fixtureId: match.id == null ? null : String(match.id),
      teamId: targetId,
      side,
      status,
      homeScore: Number(homeScore),
      awayScore: Number(awayScore),
      pointsFor: side === 'home' ? Number(homeScore) : Number(awayScore),
      pointsAgainst: side === 'home' ? Number(awayScore) : Number(homeScore),
      date: Number.isFinite(timestamp) ? timestamp : 0
    });
  }

  valid.sort((a, b) => b.date - a.date);

  return valid;
}

module.exports = {
  validateBasketballHistory
};
