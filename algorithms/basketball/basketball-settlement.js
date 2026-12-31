'use strict';

function validScore(value) {
  return value !== null &&
    value !== undefined &&
    value !== '' &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0;
}

function settleBasketballPick(pick, game) {
  if (!pick || typeof pick !== 'object' ||
      !game || typeof game !== 'object') {
    throw new Error('Pronostic ou match Basketball invalide.');
  }

  if (
    pick.gameId === null || pick.gameId === undefined ||
    game.id === null || game.id === undefined ||
    String(pick.gameId) !== String(game.id)
  ) {
    throw new Error('Identifiants du pronostic et du match incompatibles.');
  }

  const status = String(game.status || '').trim().toUpperCase();

  const base = {
    gameId: String(pick.gameId || game.id || ''),
    homeScore: validScore(game.home?.score)
      ? Number(game.home.score) : null,
    awayScore: validScore(game.away?.score)
      ? Number(game.away.score) : null,
    settledAt: null,
    source: 'SportAPI.ai'
  };

  if (status === 'POST') {
    return { ...base, status: 'POSTPONED' };
  }

  if (status === 'CANC') {
    return { ...base, status: 'CANCELLED' };
  }

  if (!['FT', 'AOT'].includes(status) ||
      base.homeScore === null ||
      base.awayScore === null) {
    return { ...base, status: 'PENDING' };
  }

  const prediction = pick.prediction || {};
  const market = String(prediction.market || '').toUpperCase();
  const outcome = String(prediction.outcome || '').toUpperCase();
  const rawLine = prediction.line;
  const hasValidLine =
    rawLine !== null &&
    rawLine !== undefined &&
    rawLine !== '' &&
    Number.isFinite(Number(rawLine));
  const line = hasValidLine ? Number(rawLine) : NaN;

  let won = false;
  let isVoid = false;

  if (market === 'MONEYLINE') {
    if (base.homeScore === base.awayScore) {
      isVoid = true;
    } else if (outcome === 'HOME_WIN') {
      won = base.homeScore > base.awayScore;
    } else if (outcome === 'AWAY_WIN') {
      won = base.awayScore > base.homeScore;
    } else {
      throw new Error('Résultat MONEYLINE invalide.');
    }
  } else if (market === 'TOTAL_POINTS') {
    if (!hasValidLine || !['OVER', 'UNDER'].includes(outcome)) {
      throw new Error('Ligne ou sélection TOTAL_POINTS invalide.');
    }

    const total = base.homeScore + base.awayScore;
    const difference = total - line;

    if (Math.abs(difference) < 1e-9) {
      isVoid = true;
    } else {
      won = outcome === 'OVER' ? difference > 0 : difference < 0;
    }
  } else if (market === 'HANDICAP') {
    if (!hasValidLine || line < 0) {
      throw new Error('Ligne HANDICAP invalide.');
    }

    let margin;

    if (outcome === 'HOME_HANDICAP') {
      margin = base.homeScore - base.awayScore - line;
    } else if (outcome === 'AWAY_HANDICAP') {
      margin = base.awayScore - base.homeScore - line;
    } else {
      throw new Error('Sélection HANDICAP invalide.');
    }

    if (Math.abs(margin) < 1e-9) {
      isVoid = true;
    } else {
      won = margin > 0;
    }
  } else {
    throw new Error(`Marché Basketball non pris en charge : ${market}`);
  }

  return {
    ...base,
    status: isVoid ? 'VOID' : won ? 'WON' : 'LOST',
    settledAt: new Date().toISOString()
  };
}

module.exports = { settleBasketballPick };
