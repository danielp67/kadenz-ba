
'use strict';

const CFG = require('../config');
const { AppError } = require('../errors');

function getUtcDay(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function getNextUtcMidnight(timestamp) {
  const date = new Date(timestamp);
  date.setUTCHours(24, 0, 0, 0);
  return date.getTime();
}

/**
 * Récupère la limite quotidienne depuis Firebase.
 * Si la valeur n'existe pas, utilise la configuration par défaut.
 */
async function getOnlineLimit(ctx) {
  const configured = await ctx.db.get('appConfig/onlineGamesPerDay');

  const value = Number(configured);

  if (
    configured !== null &&
    Number.isInteger(value) &&
    value >= 0
  ) {
    return value;
  }

  return CFG.ONLINE_GAMES_PER_DAY;
}

/**
 * Retourne le quota quotidien du joueur.
 */
async function getOnlineQuota(ctx) {
  const now = ctx.now();
  const day = getUtcDay(now);
  const limit = await getOnlineLimit(ctx);

  const usage = await ctx.db.get(
    `users/${ctx.uid}/onlineQuota/${day}`
  );

  const used = usage && Number.isInteger(usage.count)
    ? usage.count
    : 0;

  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    resetAt: getNextUtcMidnight(now),
  };
}

/**
 * Réserve une partie pour un joueur.
 *
 * Une même room ne peut être comptabilisée qu'une seule fois
 * pour un même joueur et une même journée.
 *
 * Retour :
 * { created: true|false, day: 'YYYY-MM-DD' }
 */
async function reserveOnlineGame(ctx, uid, roomId) {
  if (!uid || !roomId) {
    throw new AppError(
      'invalid-argument',
      'Réservation de partie invalide.',
      'QUOTA_RESERVATION_INVALID'
    );
  }

  const now = ctx.now();
  const day = getUtcDay(now);
  const limit = await getOnlineLimit(ctx);

  const path = `users/${uid}/onlineQuota/${day}`;

  let outcome = 'unknown';

  const result = await ctx.db.transaction(path, (current) => {
    outcome = 'unknown';

    const usage = current || {
      count: 0,
      games: {},
    };

    usage.games = usage.games || {};

    // Déjà réservé : aucune nouvelle consommation.
    if (usage.games[roomId] === true) {
      outcome = 'already_reserved';
      return;
    }

    const count = Number.isInteger(usage.count)
      ? usage.count
      : 0;

    // Quota épuisé.
    if (count >= limit) {
      outcome = 'limit_reached';
      return;
    }

    usage.games[roomId] = true;
    usage.count = count + 1;
    usage.updatedAt = now;

    outcome = 'reserved';

    return usage;
  });

  if (outcome === 'limit_reached') {
    throw new AppError(
      'resource-exhausted',
      'Limite quotidienne de parties en ligne atteinte.',
      'DAILY_LIMIT_REACHED'
    );
  }

  if (outcome === 'unknown') {
    throw new AppError(
      'internal',
      'Impossible de réserver cette partie.',
      'QUOTA_RESERVATION_FAILED'
    );
  }

  return {
    created: outcome === 'reserved' && result.committed,
    day,
  };
}

/**
 * Annule une réservation.
 *
 * La suppression est idempotente : une réservation déjà supprimée
 * ne décrémente pas une seconde fois le compteur.
 */
async function releaseOnlineGame(ctx, uid, roomId, day) {
  if (!uid || !roomId || !day) return;

  const path = `users/${uid}/onlineQuota/${day}`;
  const now = ctx.now();

  await ctx.db.transaction(path, (current) => {
    if (!current || !current.games || current.games[roomId] !== true) {
      return;
    }

    delete current.games[roomId];

    current.count = Math.max(
      0,
      (Number.isInteger(current.count) ? current.count : 0) - 1
    );

    current.updatedAt = now;

    if (current.count === 0 && Object.keys(current.games).length === 0) {
      return null;
    }

    return current;
  });
}

/**
 * Supprime les anciennes données de quotas quotidiens.
 * Conserve uniquement la journée UTC en cours.
 */
async function cleanupOnlineQuota(ctx) {
  const cutoff = new Date(ctx.now() - 2 * 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10);
  const users = await ctx.db.get('users') || {};

  const updates = {};
  let deleted = 0;

  for (const [uid, user] of Object.entries(users)) {
    const quotas = user.onlineQuota;

    if (!quotas || typeof quotas !== 'object') continue;

    for (const day of Object.keys(quotas)) {
      if (day < cutoff) {
          updates[`users/${uid}/onlineQuota/${day}`] = null;
        deleted++;
      }
    }
  }

  if (deleted > 0) {
    await ctx.db.update('', updates);
  }

  return { deleted, today };
}

module.exports = {
  getUtcDay,
  getNextUtcMidnight,
  getOnlineLimit,
  getOnlineQuota,
  reserveOnlineGame,
  releaseOnlineGame,
  cleanupOnlineQuota
};
