'use strict';

const express = require('express');

function createBasketballRouter({
  requireUser,
  pgGet,
  pool,
  getActiveBasketballDailyPicks,
  basketballService
} = {}) {
  if (typeof requireUser !== 'function') {
    throw new Error('BasketballRouter : requireUser manquant.');
  }

  if (typeof pgGet !== 'function') {
    throw new Error('BasketballRouter : pgGet manquant.');
  }

  if (
    !basketballService ||
    typeof basketballService.fetchGamesByDate !== 'function'
  ) {
    throw new Error('BasketballRouter : service Basket invalide.');
  }

  const router = express.Router();

  async function requireBasketballPremium(req, res, next) {
    try {
      const user = await pgGet(
        'SELECT premium_until FROM users WHERE id = $1',
        [req.session.userId]
      );

      const premiumActive = Boolean(
        user &&
        user.premium_until &&
        new Date(user.premium_until).getTime() > Date.now()
      );

      if (!premiumActive) {
        return res.status(403).json({
          ok: false,
          code: 'PREMIUM_REQUIRED',
          error: 'Un abonnement Premium actif est nécessaire.'
        });
      }

      return next();
    } catch (error) {
      console.error(
        '[BASKETBALL] Vérification Premium impossible :',
        error.message
      );

      return res.status(500).json({
        ok: false,
        error: 'Impossible de vérifier votre abonnement.'
      });
    }
  }

  router.get(
    '/access',
    requireUser,
    requireBasketballPremium,
    (req, res) => {
      res.set('Cache-Control', 'no-store');

      return res.json({
        ok: true,
        sport: 'basketball',
        premium: true,
        message: 'Accès Basket Premium autorisé.'
      });
    }
  );

  router.get(
    '/games',
    requireUser,
    requireBasketballPremium,
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const date = String(req.query.date || '').trim();

      const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);

      if (!dateMatch) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_DATE',
          error: 'Date obligatoire au format AAAA-MM-JJ.'
        });
      }

      const year = Number(dateMatch[1]);
      const month = Number(dateMatch[2]);
      const day = Number(dateMatch[3]);
      const leapYear =
        year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const daysPerMonth = [
        31, leapYear ? 29 : 28, 31, 30, 31, 30,
        31, 31, 30, 31, 30, 31
      ];

      if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysPerMonth[month - 1]
      ) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_DATE',
          error: 'Cette date n’existe pas dans le calendrier.'
        });
      }

      try {
        const result = await basketballService.fetchGamesByDate(date);

        return res.json({
          ok: true,
          ...result
        });
      } catch (error) {
        console.error(
          '[BASKETBALL] Chargement des matchs impossible :',
          error.message
        );

        return res.status(502).json({
          ok: false,
          code: 'BASKETBALL_FIXTURES_UNAVAILABLE',
          error: 'Impossible de charger les matchs de Basketball pour cette date.'
        });
      }
    }
  );


  function validateGameId(value) {
    const id = String(value ?? '').trim();

    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return null;
    }

    return id;
  }

  router.get(
    '/games/:id/prediction',
    requireUser,
    requireBasketballPremium,
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = validateGameId(req.params.id);
      const date = String(req.query.date || '').trim();
      if (!id) {
        return res.status(400).json({ ok: false, code: 'INVALID_GAME_ID', error: 'Identifiant de match invalide.' });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof basketballService.analyzeGame !== 'function') {
        return res.status(400).json({ ok: false, code: 'INVALID_PREDICTION_REQUEST', error: 'Date ou service de prédiction invalide.' });
      }
      try {
        const fixtures = await basketballService.fetchGamesByDate(date);
        const game = fixtures.games.find(item => String(item.id) === id);
        if (!game) {
          return res.status(404).json({ ok: false, code: 'GAME_NOT_FOUND', error: 'Match introuvable pour cette date.' });
        }
        const result = await basketballService.analyzeGame(game);
        return res.json({ ok: true, ...result });
      } catch (error) {
        console.error('[BASKETBALL] Analyse du match impossible :', error.message);
        return res.status(502).json({ ok: false, code: 'BASKETBALL_ANALYSIS_UNAVAILABLE', error: 'Analyse Basketball momentanément indisponible.' });
      }
    }
  );

  router.get(
    '/games/:id/stats',
    requireUser,
    requireBasketballPremium,
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const id = validateGameId(req.params.id);
      if (!id) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_GAME_ID',
          error: 'Identifiant de match invalide.'
        });
      }

      if (typeof basketballService.fetchGameStats !== 'function') {
        return res.status(503).json({
          ok: false,
          code: 'BASKETBALL_STATS_UNAVAILABLE',
          error: 'Les statistiques collectives sont momentanément indisponibles.'
        });
      }

      try {
        const result = await basketballService.fetchGameStats(id);
        return res.json({ ok: true, ...result });
      } catch (error) {
        console.error('[BASKETBALL] Statistiques collectives indisponibles :', error.message);
        return res.status(502).json({
          ok: false,
          code: 'BASKETBALL_STATS_UNAVAILABLE',
          error: 'Impossible de charger les statistiques collectives.'
        });
      }
    }
  );

  router.get(
    '/games/:id/players',
    requireUser,
    requireBasketballPremium,
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const id = validateGameId(req.params.id);
      if (!id) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_GAME_ID',
          error: 'Identifiant de match invalide.'
        });
      }

      if (typeof basketballService.fetchGamePlayers !== 'function') {
        return res.status(503).json({
          ok: false,
          code: 'BASKETBALL_PLAYERS_UNAVAILABLE',
          error: 'Les statistiques des joueurs sont momentanément indisponibles.'
        });
      }

      try {
        const result = await basketballService.fetchGamePlayers(id);
        return res.json({ ok: true, ...result });
      } catch (error) {
        console.error('[BASKETBALL] Statistiques des joueurs indisponibles :', error.message);
        return res.status(502).json({
          ok: false,
          code: 'BASKETBALL_PLAYERS_UNAVAILABLE',
          error: 'Impossible de charger les statistiques des joueurs.'
        });
      }
    }
  );

  router.get(
    '/publications',
    requireUser,
    requireBasketballPremium,
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      if (
        !pool ||
        typeof getActiveBasketballDailyPicks !== 'function'
      ) {
        return res.status(503).json({
          ok: false,
          code: 'BASKETBALL_PUBLICATIONS_UNAVAILABLE',
          error: 'Les publications Basketball sont momentanément indisponibles.'
        });
      }

      try {
        const result = await getActiveBasketballDailyPicks(pool);

        return res.json({
          ok: true,
          ...result
        });
      } catch (error) {
        console.error(
          '[BASKETBALL] Erreur de lecture des publications :',
          error.message
        );

        return res.status(500).json({
          ok: false,
          code: 'BASKETBALL_PUBLICATIONS_ERROR',
          error: 'Impossible de charger les publications Basketball.'
        });
      }
    }
  );

  return router;
}

module.exports = { createBasketballRouter };
