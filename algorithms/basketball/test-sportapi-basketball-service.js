'use strict';

const assert = require('node:assert/strict');
const {
  createBasketballService
} = require('./sportapi-basketball-service');

async function main() {
  const previousKey = process.env.SPORTAPI_KEY;
  process.env.SPORTAPI_KEY = 'test-key';

  const calls = [];
  const quotaCalls = [];

  const service = createBasketballService({
    reserveCall: async label => {
      quotaCalls.push(label);
    },
    fetchImpl: async url => {
      calls.push(url);

      if (url.endsWith('/basketball/games/123')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 123,
              start: '2026-12-31T10:00:00Z',
              status: 'FT',
              home: { id: 10, name: 'Team One', score: 85 },
              away: { id: 20, name: 'Team Two', score: 78 }
            }
          })
        };
      }

      if (url.endsWith('/basketball/games/124')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 999,
              start: '2026-12-31T10:00:00Z',
              status: 'FT',
              home: { id: 10, name: 'Team One', score: 85 },
              away: { id: 20, name: 'Team Two', score: 78 }
            }
          })
        };
      }

      if (url.endsWith('/basketball/games/125')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: null
          })
        };
      }

      if (url.endsWith('/basketball/games/126')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: false
          })
        };
      }

      if (url.endsWith('/basketball/games/127')) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: async () => 'Match introuvable'
        };
      }

      if (url.endsWith('/basketball/games/123/stats')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            game: { id: 123 },
            data: {
              home: { pts: 85, reb: 40, ast: 20 },
              away: { pts: 78, reb: 35, ast: 17 }
            }
          })
        };
      }

      if (url.endsWith('/basketball/games/123/players')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            game: { id: 123 },
            data: {
              home: [{
                player: { id: 10, name: 'Player One' },
                points: 20,
                rebounds: 8,
                assists: 5
              }],
              away: [{
                player: { id: 20, name: 'Player Two' },
                points: 18,
                rebounds: 6,
                assists: 4
              }]
            }
          })
        };
      }

      if (url.includes('/basketball/teams/10/games')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            team: { id: 10, name: 'Team One' },
            count: 1,
            data: [{ id: 501, status: 'FT' }]
          })
        };
      }

      if (url.endsWith('/basketball/games/h2h/10/20')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            teams: {
              home: { id: 10, name: 'Team One' },
              away: { id: 20, name: 'Team Two' }
            },
            summary: { total: 1 },
            data: [{ id: 501, status: 'FT' }]
          })
        };
      }

      throw new Error(`URL inattendue : ${url}`);
    }
  });

  try {
    const stats = await service.fetchGameStats(123);

    assert.equal(stats.gameId, '123');
    assert.equal(stats.stats.home.pts, 85);
    assert.equal(stats.stats.away.pts, 78);

    const players = await service.fetchGamePlayers(123);

    assert.equal(players.gameId, '123');
    assert.equal(players.players.home[0].player.name, 'Player One');
    assert.equal(players.players.away[0].player.name, 'Player Two');

    const history = await service.fetchTeamGames(10);
    assert.equal(history.team.id, 10);
    assert.equal(history.games[0].id, 501);
    const repeatedHistory = await service.fetchTeamGames(10);
    assert.equal(repeatedHistory.team.id, 10);
    assert.equal(repeatedHistory.cached, true);
    assert.equal(calls.length, 3);
    assert.equal(quotaCalls.length, 3);


    const filteredHistory = await service.fetchTeamGames(10, { season: '2025', league: 'nba', limit: 50 });
    assert.equal(filteredHistory.games[0].id, 501);
    assert.match(calls[3], /season=2025/);
    assert.match(calls[3], /league=nba/);
    assert.match(calls[3], /limit=50/);

    await assert.rejects(
      () => service.fetchTeamGames(10, { limit: 201 }),
      /Limite historique Basketball invalide/
    );

    const h2h = await service.fetchHeadToHead(10, 20);
    assert.equal(h2h.teams.home.id, 10);
    assert.equal(h2h.games[0].id, 501);

    await assert.rejects(
      () => service.fetchTeamGames('../10'),
      /Identifiant équipe invalide/
    );

    await assert.rejects(
      () => service.fetchHeadToHead(10, 10),
      /équipes doivent être différentes/
    );

    await assert.rejects(
      () => service.fetchGameStats('../123'),
      /Identifiant match invalide/
    );

    await assert.rejects(
      () => service.fetchGamePlayers(0),
      /Identifiant match invalide/
    );

    const fetchedGame = await service.fetchGameById(123);
    assert.equal(fetchedGame.game.id, '123');
    assert.equal(fetchedGame.game.status, 'FT');
    assert.equal(fetchedGame.game.home.score, 85);
    assert.equal(fetchedGame.game.away.score, 78);

    await assert.rejects(
      () => service.fetchGameById(124),
      /Match Basketball absent ou identifiant invalide/
    );

    await assert.rejects(
      () => service.fetchGameById(125),
      /Match Basketball absent ou identifiant invalide/
    );

    await assert.rejects(
      () => service.fetchGameById(126),
      /Réponse SportAPI Basketball invalide/
    );

    await assert.rejects(
      () => service.fetchGameById(127),
      /HTTP 404/
    );

    await assert.rejects(
      () => service.fetchGameById('../123'),
      /Identifiant match invalide/
    );

    assert.equal(calls.length, 10);
    assert.equal(quotaCalls.length, 10);
    assert.deepEqual(quotaCalls, [
      'basketball-game-stats',
      'basketball-game-players',
      'basketball-team-games',
      'basketball-team-games',
      'basketball-head-to-head',
      'basketball-game-by-id',
      'basketball-game-by-id',
      'basketball-game-by-id',
      'basketball-game-by-id',
      'basketball-game-by-id'
    ]);

    console.log('OK : statistiques collectives validées.');
    console.log('OK : statistiques individuelles validées.');
    console.log('OK : historique des équipes et filtres validés.');
    console.log('OK : confrontations directes validées.');
    console.log('OK : identifiants invalides rejetés.');
    console.log('OK : quota réservé uniquement pour les appels valides.');
    console.log('TOUS LES TESTS BASKETBALL SONT RÉUSSIS.');
  } finally {
    if (previousKey === undefined) {
      delete process.env.SPORTAPI_KEY;
    } else {
      process.env.SPORTAPI_KEY = previousKey;
    }
  }
}

main().catch(error => {
  console.error('ÉCHEC DES TESTS BASKETBALL :', error);
  process.exitCode = 1;
});
