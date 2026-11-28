
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { makeEnv, rejects } = require('./helpers');

const quota = require('../src/handlers/quota');

test('quota : limite par défaut à 10 parties', async () => {
  const env = makeEnv();

  const result = await quota.getOnlineQuota(env.ctx('player1'));

  assert.equal(result.limit, 10);
  assert.equal(result.used, 0);
  assert.equal(result.remaining, 10);
});

test('quota : lecture de la limite configurée dans Firebase', async () => {
  const env = makeEnv();

  await env.db.set('appConfig/onlineGamesPerDay', 5);

  const result = await quota.getOnlineQuota(env.ctx('player1'));

  assert.equal(result.limit, 5);
  assert.equal(result.remaining, 5);
});

test('quota : réservation incrémente le compteur', async () => {
  const env = makeEnv();

  const result = await quota.reserveOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1'
  );

  assert.equal(result.created, true);

  const usage = await env.db.get(
    `users/player1/onlineQuota/${result.day}`
  );

  assert.equal(usage.count, 1);
  assert.equal(usage.games.ROOM1, true);
});

test('quota : une même room ne consomme pas deux parties', async () => {
  const env = makeEnv();

  const first = await quota.reserveOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1'
  );

  const second = await quota.reserveOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1'
  );

  assert.equal(first.created, true);
  assert.equal(second.created, false);

  const usage = await env.db.get(
    `users/player1/onlineQuota/${first.day}`
  );

  assert.equal(usage.count, 1);
});

test('quota : deux rooms consomment deux parties', async () => {
  const env = makeEnv();

  await quota.reserveOnlineGame(env.ctx('player1'), 'player1', 'ROOM1');
  await quota.reserveOnlineGame(env.ctx('player1'), 'player1', 'ROOM2');

  const result = await quota.getOnlineQuota(env.ctx('player1'));

  assert.equal(result.used, 2);
  assert.equal(result.remaining, 8);
});

test('quota : refuse une nouvelle partie lorsque la limite est atteinte', async () => {
  const env = makeEnv();

  await env.db.set('appConfig/onlineGamesPerDay', 2);

  await quota.reserveOnlineGame(env.ctx('player1'), 'player1', 'ROOM1');
  await quota.reserveOnlineGame(env.ctx('player1'), 'player1', 'ROOM2');

  const error = await rejects(
    quota.reserveOnlineGame(env.ctx('player1'), 'player1', 'ROOM3'),
    'resource-exhausted'
  );

  assert.equal(error.key, 'DAILY_LIMIT_REACHED');

  const result = await quota.getOnlineQuota(env.ctx('player1'));

  assert.equal(result.used, 2);
  assert.equal(result.remaining, 0);
});

test('quota : libération d’une réservation décrémente le compteur', async () => {
  const env = makeEnv();

  const reservation = await quota.reserveOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1'
  );

    await quota.releaseOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1',
    reservation.day
    );

  const result = await quota.getOnlineQuota(env.ctx('player1'));

  assert.equal(result.used, 0);
  assert.equal(result.remaining, 10);
});

test('quota : libérer deux fois la même réservation ne décrémente pas deux fois', async () => {
  const env = makeEnv();
  await env.db.set('appConfig/onlineGamesPerDay', 10);

  const reservation = await quota.reserveOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1'
  );

  await quota.releaseOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1',
    reservation.day
  );

  await quota.releaseOnlineGame(
    env.ctx('player1'),
    'player1',
    'ROOM1',
    reservation.day
  );

  const quotaResult = await quota.getOnlineQuota(env.ctx('player1'));

  assert.equal(quotaResult.used, 0);
  assert.equal(quotaResult.remaining, 10);
});

test('quota : chaque joueur possède son propre compteur', async () => {
  const env = makeEnv();

  await quota.reserveOnlineGame(env.ctx('player1'), 'player1', 'ROOM1');
  await quota.reserveOnlineGame(env.ctx('player2'), 'player2', 'ROOM1');

  const p1 = await quota.getOnlineQuota(env.ctx('player1'));
  const p2 = await quota.getOnlineQuota(env.ctx('player2'));

  assert.equal(p1.used, 1);
  assert.equal(p2.used, 1);
});
