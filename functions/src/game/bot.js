'use strict';

const ENGINE = require('../engine');
const { replay } = require('../replay');

const BOT_UID = 'bot_john';
const BOT_NAME = 'John (IA)';

function encodeAction(action) {
  if (action.draw) return 'D';
  const m = action.move;
  const source = m.source === ENGINE.TAB ? `T${m.sourceIndex}` : m.source;
  return `${source}>${m.target}${m.targetIndex}`;
}

/**
 * Construit un plan déterministe et conserve un état après chaque action.
 * Les checkpoints sont exécutés progressivement par botWorker.js.
 */
function createBotPlan(seed, playerIndex, randomInt = (max) => Math.floor(Math.random() * max)) {
  const engine = new ENGINE.GameEngine(ENGINE.playable(seed, playerIndex));
  const tokens = [];
  const steps = [];
  let guard = 0;

  while (!engine.finished && guard++ < 20_000) {
    const action = ENGINE.greedyNext(engine);
    if (action.move) {
      const result = engine.apply(action.move);
      if (!result.success) break;
      tokens.push(encodeAction(action));
    } else if (action.draw) {
      if (!engine.draw()) break;
      tokens.push('D');
    } else {
      break;
    }
    steps.push({ remaining: engine.cardsRemaining, charges: engine.charges });
  }

  const log = tokens.join(',');
  const checked = replay({ seed, playerIndex, log, malus: 0 });
  if (!checked.ok) throw new Error(`Plan de John invalide : ${checked.reason}`);

  const variation = Math.max(0, Math.min(14_999, Number(randomInt(15_000)) || 0));
  const finishDelayMs = Math.min(210_000, Math.max(35_000, checked.actions * 420) + variation);
  const intervalMs = Math.max(250, Math.floor(finishDelayMs / Math.max(1, steps.length)));

  const timeline = steps.map((step, index) => ({
    at: Math.min(finishDelayMs, (index + 1) * intervalMs),
    remaining: step.remaining,
    charges: step.charges,
    seq: index + 1,
  }));

  return {
    uid: BOT_UID,
    name: BOT_NAME,
    actions: checked.actions,
    log,
    finishDelayMs,
    remaining: checked.remaining,
    timeline,
  };
}

module.exports = { BOT_UID, BOT_NAME, createBotPlan };
