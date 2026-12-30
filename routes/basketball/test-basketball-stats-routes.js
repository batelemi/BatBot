'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { createBasketballRouter } = require('./index');

async function main() {
  const calls = [];

  const app = express();

  app.use((req, res, next) => {
    req.session = {
      userId: Number(req.headers['x-test-user'] || 1)
    };
    next();
  });

  const basketballService = {
    fetchGamesByDate: async () => ({ games: [] }),
    fetchGameStats: async id => {
      calls.push(`stats:${id}`);
      return {
        sport: 'basketball',
        gameId: id,
        stats: {
          home: { pts: 85 },
          away: { pts: 78 }
        }
      };
    },
    fetchGamePlayers: async id => {
      calls.push(`players:${id}`);
      return {
        sport: 'basketball',
        gameId: id,
        players: { home: [], away: [] }
      };
    }
  };

  const router = createBasketballRouter({
    requireUser: (req, res, next) => next(),
    pgGet: async (sql, params) => {
      const userId = params[0];

      if (userId === 2) {
        return { premium_until: new Date(Date.now() - 60000) };
      }

      if (userId === 3) {
        return { premium_until: null };
      }

      return { premium_until: new Date(Date.now() + 3600000) };
    },
    basketballService
  });

  app.use('/api/basketball', router);

  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, userId = 1) {
    return fetch(`${base}${path}`, {
      headers: { 'x-test-user': String(userId) }
    });
  }

  try {
    let response = await request('/api/basketball/games/123/stats');
    assert.equal(response.status, 200);
    let body = await response.json();
    assert.equal(body.stats.home.pts, 85);

    response = await request('/api/basketball/games/123/players');
    assert.equal(response.status, 200);
    body = await response.json();
    assert.deepEqual(body.players.home, []);

    response = await request('/api/basketball/games/0/stats');
    assert.equal(response.status, 400);

    response = await request('/api/basketball/games/../stats');
    assert.notEqual(response.status, 200);

    response = await request('/api/basketball/games/123/stats', 2);
    assert.equal(response.status, 403);

    response = await request('/api/basketball/games/123/players', 3);
    assert.equal(response.status, 403);

    assert.deepEqual(calls, ['stats:123', 'players:123']);

    console.log('OK : statistiques collectives accessibles en Premium.');
    console.log('OK : statistiques individuelles accessibles en Premium.');
    console.log('OK : identifiants invalides refusés.');
    console.log('OK : Premium expiré ou absent refusé.');
    console.log('OK : aucune requête au service pour les comptes refusés.');
    console.log('TOUS LES TESTS DES ROUTES BASKETBALL SONT RÉUSSIS.');
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

main().catch(error => {
  console.error('ÉCHEC DES TESTS DES ROUTES BASKETBALL :', error);
  process.exitCode = 1;
});
