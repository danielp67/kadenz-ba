'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers');
const { ensureProfile } = require('../src/handlers/profile');
const M = require('../src/handlers/matchmaking');
const { createBotPlan, BOT_UID, BOT_NAME } = require('../src/game/bot');
const { replay } = require('../src/replay');
const { resolveRound } = require('../src/handlers/rounds');
const { runBotMatch } = require('../src/game/botWorker');

 test('John : son plan est un journal valide pour le moteur serveur', () => {
  const seed = 123456;
  const plan = createBotPlan(seed, 1, () => 0);
  assert.equal(plan.uid, BOT_UID);
  assert.equal(plan.name, BOT_NAME);
  assert.ok(plan.actions > 0);
  assert.equal(replay({ seed, playerIndex: 1, log: plan.log }).ok, true);
});

test('quickMatch : un joueur seul reçoit John après 30 secondes', async () => {
  const env = makeEnv();
  await ensureProfile(env.ctx('human'), { name: 'Testeur' });
  const first = await M.quickMatch(env.ctx('human'));
  assert.equal(first.status, 'WAITING');

  env.advance(29_999);
  const before = await M.quickMatch(env.ctx('human'));
  assert.equal(before.status, 'WAITING');

  env.advance(1);
  const matched = await M.quickMatch(env.ctx('human'));
  assert.equal(matched.status, 'MATCHED');
  assert.equal(matched.botMatch, true);

  const room = await env.db.get(`rooms/${matched.code}`);
  assert.equal(room.isBotMatch, true);
  assert.equal(room.ranked, false);
  assert.equal(Object.keys(room.players).length, 2);
  assert.equal(room.players[BOT_UID].name, BOT_NAME);
  assert.equal(room.players[BOT_UID].isBot, true);
  assert.equal(room.players.human.playerIndex, 0);
  assert.equal(room.players[BOT_UID].playerIndex, 1);
  assert.equal(await env.db.get(`users/${BOT_UID}`), null);
  assert.equal(await env.db.get(`users/human/currentRoom`), matched.code);
});

test('une partie contre John ne modifie aucune progression du joueur', async () => {
  const env = makeEnv();
  await ensureProfile(env.ctx('human'), { name: 'Testeur' });
  const before = await env.db.get('users/human');
  const now = env.clock.t;
  const code = 'BOT01';
  await env.db.set(`rooms/${code}`, {
    code, status: 'PLAYING', ranked: false, isBotMatch: true,
    seed: 123456, startAt: now - 60_000, finishes: { [BOT_UID]: { at: 1000, receivedAt: now - 59_000 } },
    players: {
      human: { name: 'Testeur', joinedAt: now, playerIndex: 0 },
      [BOT_UID]: { name: BOT_NAME, joinedAt: now + 1, playerIndex: 1, isBot: true },
    },
  });

  const result = await resolveRound(env.ctx('system'), code);
  const after = await env.db.get('users/human');
  assert.equal(result.ranked, false);
  assert.equal(result.ranking.length, 2);
  assert.equal(result.ranking.find((p) => p.uid === BOT_UID).isBot, true);
  assert.equal(after.xp, before.xp);
  assert.equal(after.coins, before.coins);
  assert.equal(after.games, before.games);
  assert.equal(after.wins, before.wins);
  assert.equal(await env.db.get(`users/${BOT_UID}`), null);
});


test('John publie sa progression, attaque et termine réellement la manche', async () => {
  const env = makeEnv();
  const now = env.clock.t;
  const code = 'BOT02';
  await env.db.set(`rooms/${code}`, {
    code, status: 'PLAYING', ranked: false, isBotMatch: true,
    seed: 123456, startAt: now - 30_000,
    players: {
      human: { name: 'Testeur', joinedAt: now, playerIndex: 0 },
      [BOT_UID]: { name: BOT_NAME, joinedAt: now + 1, playerIndex: 1, isBot: true },
    },
    botPlan: { timeline: [
      { at: 1000, remaining: 9, charges: 3, seq: 1 },
      { at: 9000, remaining: 5, charges: 6, seq: 2 },
      { at: 18000, remaining: 0, charges: 9, seq: 3 },
    ] },
  });

  const result = await runBotMatch(env.ctx('system'), code);
  const room = await env.db.get(`rooms/${code}`);
  assert.equal(result.finished, true);
  assert.equal(result.attacksSent, 3);
  assert.equal(room.progress[BOT_UID].remaining, 0);
  assert.equal(room.progress[BOT_UID].seq, 3);
  assert.equal(Object.keys(room.events).length, 3);
  assert.equal(room.events.k000001.type, 'ATTACK');
  assert.equal(room.events.k000001.from, BOT_UID);
  assert.equal(room.events.k000001.to, 'human');
  assert.ok(room.finishes[BOT_UID]);
  assert.equal(room.result.ranking[0].uid, BOT_UID);
});
