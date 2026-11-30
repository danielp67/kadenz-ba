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
 * Simule une partie complète de John avec le même moteur que celui utilisé pour valider les humains.
 * Le plan reste côté serveur : le client ne peut ni modifier ses coups ni ses performances.
 */
function createBotPlan(seed, playerIndex, randomInt = (max) => Math.floor(Math.random() * max)) {
  const engine = new ENGINE.GameEngine(ENGINE.playable(seed, playerIndex));
  const tokens = [];
  let guard = 0;

  while (!engine.finished && guard++ < 20_000) {
    const action = ENGINE.greedyNext(engine);
    if (action.move) {
      engine.apply(action.move);
      tokens.push(encodeAction(action));
    } else if (action.draw) {
      if (!engine.draw()) break;
      tokens.push('D');
    } else {
      break;
    }
  }

  const log = tokens.join(',');
  const checked = replay({ seed, playerIndex, log, malus: 0 });
  if (!checked.ok) throw new Error(`Plan de John invalide : ${checked.reason}`);

  // Tempo volontairement humain : durée liée au nombre d'actions, avec une petite variation.
  const variation = Math.max(0, Math.min(14_999, Number(randomInt(15_000)) || 0));
  const finishDelayMs = Math.max(35_000, checked.actions * 420) + variation;

  return {
    uid: BOT_UID,
    name: BOT_NAME,
    actions: checked.actions,
    log,
    finishDelayMs,
    remaining: checked.remaining,
  };
}

module.exports = { BOT_UID, BOT_NAME, createBotPlan };
