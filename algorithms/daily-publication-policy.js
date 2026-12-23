'use strict';

const PREMIUM_LEAGUE_IDS = new Set([
  24, 1, 3, 2, 9, 18, 22, 23, 13, 8, 16, 89, 87,
  94, 68116, 68117, 68084, 43642, 58, 28, 31, 30, 32
]);

const FREE_LEAGUE_IDS = new Set([
  57, 70, 56, 55, 54, 60, 61, 79, 66, 64, 68, 78, 69
]);

function getLeagueId(fixture) {
  const rawId = fixture?.league?.id;
  const id = Number(rawId);

  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isPremiumLeague(fixture) {
  const id = getLeagueId(fixture);

  // Toute compétition identifiée non réservée au Gratuit
  // peut être examinée par le moteur Premium.
  return id !== null && !FREE_LEAGUE_IDS.has(id);
}

function isFreeLeague(fixture) {
  const id = getLeagueId(fixture);
  return id !== null && FREE_LEAGUE_IDS.has(id);
}

module.exports = {
  PREMIUM_LEAGUE_IDS,
  FREE_LEAGUE_IDS,
  getLeagueId,
  isPremiumLeague,
  isFreeLeague
};
