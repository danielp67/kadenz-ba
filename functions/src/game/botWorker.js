'use strict';

const CFG = require('../config');
const ENGINE = require('../engine');
const { BOT_UID } = require('./bot');
const { resolveRound } = require('../handlers/rounds');

/**
 * Exécute le plan de John dans le temps. Cette fonction est déclenchée par
 * la création d'une room bot et tourne côté serveur pendant la manche.
 */
async function runBotMatch(ctx, code) {
  let claimed = false;
  const now = ctx.now();

  await ctx.db.transaction(`rooms/${code}/botWorker`, (cur) => {
    claimed = false;
    if (cur && now - (cur.startedAt || 0) < 6 * 60_000) return cur;
    claimed = true;
    return { startedAt: now, status: 'RUNNING' };
  });
  if (!claimed) return { skipped: true };

  let room = await ctx.db.get(`rooms/${code}`);
  if (!room || !room.isBotMatch || !room.players || !room.players[BOT_UID]) {
    await ctx.db.update(`rooms/${code}/botWorker`, { status: 'SKIPPED', finishedAt: ctx.now() });
    return { skipped: true };
  }

  const timeline = room.botPlan && room.botPlan.timeline;
  if (!Array.isArray(timeline) || !timeline.length) {
    await ctx.db.update(`rooms/${code}/botWorker`, { status: 'ERROR', error: 'BOT_PLAN_MISSING' });
    return { error: 'BOT_PLAN_MISSING' };
  }

  const startAt = Number(room.startAt) || ctx.now();
  let consumedCharges = 0;
  let attacksSent = 0;
  let lastAttackAt = -Infinity;
  let seq = 0;
  let lastProgressAt = -500;
  let lastRemaining = ENGINE.CFG.MAIN_PILE_SIZE;

  // Progression initiale visible pendant le compte à rebours.
  await ctx.db.set(`rooms/${code}/progress/${BOT_UID}`, {
    remaining: ENGINE.CFG.MAIN_PILE_SIZE, t: 0, seq: 0,
  });

  for (const step of timeline) {
    const targetTime = startAt + step.at;
    const wait = targetTime - ctx.now();
    if (wait > 0) await ctx.sleep(wait);

    room = await ctx.db.get(`rooms/${code}`);
    if (!room || room.status !== 'PLAYING' || room.finishes && room.finishes[BOT_UID]) {
      await ctx.db.update(`rooms/${code}/botWorker`, { status: 'STOPPED', finishedAt: ctx.now() });
      return { stopped: true };
    }

    const logicalTime = Math.max(0, ctx.now() - startAt);
    // Limite les écritures à environ 2/s, sauf lorsqu'une carte de la pile principale
    // vient d'être retirée : la barre reste fluide sans marteler Realtime Database.
    if (step.at - lastProgressAt >= 500 || step.remaining !== lastRemaining || step.remaining === 0) {
      await ctx.db.set(`rooms/${code}/progress/${BOT_UID}`, {
        remaining: step.remaining,
        t: Math.min(step.at, logicalTime),
        seq: ++seq,
      });
      lastProgressAt = step.at;
      lastRemaining = step.remaining;
    }

    // Une attaque est possible après 3 charges. Le serveur impose aussi
    // le délai et le plafond déjà utilisés par les joueurs humains.
    const availableCharges = Math.max(0, Number(step.charges || 0) - consumedCharges);
    if (
      availableCharges >= ENGINE.CFG.ATTACK_GAUGE_MAX &&
      attacksSent < CFG.MAX_ATTACKS_PER_ROUND &&
      step.at - lastAttackAt >= CFG.ATTACK_COOLDOWN_MS
    ) {
      const humanUid = Object.keys(room.players).find((id) => id !== BOT_UID && !room.players[id].isBot);
      if (humanUid && !(room.finishes && room.finishes[humanUid])) {
        const key = ctx.db.pushKey(`rooms/${code}/events`);
        const attackAt = ctx.now();
        await ctx.db.set(`rooms/${code}/events/${key}`, {
          type: 'ATTACK', from: BOT_UID, to: humanUid, at: attackAt,
        });
        attacksSent++;
        consumedCharges += ENGINE.CFG.ATTACK_GAUGE_MAX;
        lastAttackAt = step.at;
        await ctx.db.set(`rooms/${code}/attackState/${BOT_UID}`, {
          last: attackAt, count: attacksSent,
        });
      }
    }
  }

  room = await ctx.db.get(`rooms/${code}`);
  if (!room || room.status !== 'PLAYING' || room.finishes && room.finishes[BOT_UID]) {
    await ctx.db.update(`rooms/${code}/botWorker`, { status: 'STOPPED', finishedAt: ctx.now() });
    return { stopped: true };
  }

  const finishedAt = Math.max(0, ctx.now() - startAt);
  const receivedAt = ctx.now();
  await ctx.db.set(`rooms/${code}/finishes/${BOT_UID}`, {
    at: finishedAt,
    receivedAt,
  });
  await ctx.db.update(`rooms/${code}/botWorker`, {
    status: 'FINISHED', finishedAt: receivedAt, attacksSent,
  });

  // Laisse la même fenêtre de grâce que pour les humains, puis publie le résultat.
  await ctx.sleep(CFG.FINALIZE_GRACE_MS);
  const latest = await ctx.db.get(`rooms/${code}`);
  if (latest && latest.status !== 'FINISHED') await resolveRound(ctx, code);
  return { finished: true, attacksSent };
}

module.exports = { runBotMatch };
