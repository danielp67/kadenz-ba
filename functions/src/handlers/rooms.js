'use strict';
const CFG = require('../config');
const { AppError } = require('../errors');
const { generateCode, normalizeCode } = require('../codes');
const { getOrCreateProfile } = require('./profile');
const { reserveOnlineGame, releaseOnlineGame } = require('./quota');

// ------------------------------------------------------------------ outils

/** Limite le nombre de tentatives par minute (anti brute-force des codes, 55.7). */
async function checkRateLimit(ctx, key, { max, windowMs }) {
  const now = ctx.now();
  let blocked = false;
  await ctx.db.transaction(`rateLimits/${ctx.uid}/${key}`, (cur) => {
    blocked = false;
    if (!cur || now - cur.start > windowMs) return { start: now, count: 1 };
    if (cur.count >= max) { blocked = true; return cur; }
    return { start: cur.start, count: cur.count + 1 };
  });
  if (blocked) throw new AppError('resource-exhausted', 'Trop de tentatives. Réessayez dans un instant.', 'TOO_MANY_ATTEMPTS');
}

function playersSorted(room) {
  return Object.entries(room.players || {})
    .map(([uid, p]) => ({ uid, ...p }))
    .sort((a, b) => (a.joinedAt - b.joinedAt) || (a.uid < b.uid ? -1 : 1));
}

/** Crée une room avec un code libre (réessaie en cas de collision). */
async function createRoomWithFreeCode(ctx, buildRoom) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = generateCode(ctx.randomInt);
    const room = buildRoom(code);
    const res = await ctx.db.transaction(`rooms/${code}`, (cur) => (cur === null ? room : undefined));
    if (res.committed) return code;
  }
  throw new AppError('internal', 'Impossible de créer la partie. Réessayez.', 'ROOM_CREATE_FAILED');
}

// ------------------------------------------------------------------ quitter

/** Retire `uid` de la room. LOBBY : il disparaît (et l'hôte est transféré si besoin). Partie en cours : il est marqué "parti". */
async function leaveRoomInternal(ctx, uid, code) {
  const now = ctx.now();
  await ctx.db.transaction(`rooms/${code}`, (cur) => {
    if (cur === null) return null;
    if (!cur.players || !cur.players[uid]) return cur;
    if (cur.status === 'LOBBY') {
      delete cur.players[uid];
      const left = playersSorted(cur);
      if (left.length === 0) return null;
      if (cur.hostUid === uid) {                  // migration d'hôte : le plus ancien présent reprend la main
        cur.hostUid = left[0].uid;
        cur.players[left[0].uid].ready = true;
      }
    } else {
      cur.players[uid].left = true;
      cur.players[uid].connected = false;
    }
    cur.updatedAt = now;
    return cur;
  });
  await ctx.db.remove(`users/${uid}/currentRoom`);
}

async function leaveCurrentRoom(ctx, uid, exceptCode) {
  const current = await ctx.db.get(`users/${uid}/currentRoom`);
  if (current && current !== exceptCode) await leaveRoomInternal(ctx, uid, current);
}

// ------------------------------------------------------------------ callables

async function createRoom(ctx, data) {
  if (data.visibility !== undefined && data.visibility !== 'PRIVATE') {
    throw new AppError('invalid-argument', 'Seules les parties privées se créent à la main.', 'PUBLIC_FORBIDDEN');
  }
  const profile = await getOrCreateProfile(ctx);
  await leaveCurrentRoom(ctx, ctx.uid, null);
  const now = ctx.now();
  const code = await createRoomWithFreeCode(ctx, (c) => ({
    code: c, hostUid: ctx.uid, status: 'LOBBY', visibility: 'PRIVATE', ranked: false,
    maxPlayers: CFG.MAX_PLAYERS, createdAt: now, updatedAt: now,
    players: { [ctx.uid]: { name: profile.name, ready: true, connected: true, joinedAt: now } },
  }));
  await ctx.db.set(`users/${ctx.uid}/currentRoom`, code);
  return { code };
}

async function joinRoom(ctx, data) {
  await checkRateLimit(ctx, 'join', CFG.JOIN_RATE_LIMIT);
  const code = normalizeCode(data.code);
  if (!code) throw new AppError('invalid-argument', 'Code invalide : 5 caractères attendus.', 'CODE_INVALID');
  const profile = await getOrCreateProfile(ctx);
  await leaveCurrentRoom(ctx, ctx.uid, code);

  const now = ctx.now();
  let failure = null;
  const res = await ctx.db.transaction(`rooms/${code}`, (cur) => {
    failure = null;
    if (cur === null) { failure = ['not-found', 'Code introuvable. Vérifiez-le auprès de votre ami.', 'ROOM_NOT_FOUND']; return null; }
    if (cur.players && cur.players[ctx.uid]) return cur;                 // déjà dedans : on laisse faire
    if (cur.status !== 'LOBBY') { failure = ['failed-precondition', 'La partie a déjà commencé.', 'ROOM_STARTED']; return cur; }
    if (Object.keys(cur.players || {}).length >= cur.maxPlayers) { failure = ['resource-exhausted', 'La partie est pleine.', 'ROOM_FULL']; return cur; }
    cur.players[ctx.uid] = { name: profile.name, ready: false, connected: true, joinedAt: now };
    cur.updatedAt = now;
    return cur;
  });
  if (failure) throw new AppError(failure[0], failure[1], failure[2]);
  if (!res.value) throw new AppError('not-found', 'Code introuvable. Vérifiez-le auprès de votre ami.', 'ROOM_NOT_FOUND');
  await ctx.db.set(`users/${ctx.uid}/currentRoom`, code);
  return { code };
}

async function leaveRoom(ctx, data) {
  const code = normalizeCode(data.code);
  if (!code) throw new AppError('invalid-argument', 'Code invalide.', 'CODE_INVALID');
  await leaveRoomInternal(ctx, ctx.uid, code);
  return { ok: true };
}

async function setReady(ctx, data) {
  const code = normalizeCode(data.code);
  if (!code) throw new AppError('invalid-argument', 'Code invalide.', 'CODE_INVALID');
  let failure = null;
  await ctx.db.transaction(`rooms/${code}`, (cur) => {
    failure = null;
    if (cur === null) { failure = ['not-found', 'Partie introuvable.', 'ROOM_NOT_FOUND']; return null; }
    if (!cur.players || !cur.players[ctx.uid]) { failure = ['permission-denied', "Vous n'êtes pas dans cette partie.", 'NOT_IN_ROOM']; return cur; }
    if (cur.status !== 'LOBBY') { failure = ['failed-precondition', 'La partie a déjà commencé.', 'ROOM_STARTED']; return cur; }
    cur.players[ctx.uid].ready = cur.hostUid === ctx.uid ? true : !!data.ready;
    cur.updatedAt = ctx.now();
    return cur;
  });
  if (failure) throw new AppError(failure[0], failure[1], failure[2]);
  return { ok: true };
}

/** L'hôte lance la partie : le serveur tire la graine et fixe l'instant du GO (horloge serveur unique pour tous). */
/**
 * L'hôte lance la partie.
 *
 * Le verrou startLock évite que deux appels concurrents réservent ou
 * libèrent les quotas de la même room de manière incohérente.
 *
 * Si une fonction s'interrompt brutalement, le verrou expire après
 * START_LOCK_TTL_MS. Une nouvelle tentative peut alors reprendre.
 */
const START_LOCK_TTL_MS = 30_000;

async function startGame(ctx, data) {
  const code = normalizeCode(data.code);

  if (!code) {
    throw new AppError('invalid-argument', 'Code invalide.', 'CODE_INVALID');
  }

  const now = ctx.now();
  const lockId = `${ctx.uid}_${now}_${ctx.randomSeed()}`;

  // 1. Verrouiller le démarrage et vérifier les conditions du lobby.
  let failure = null;
  let playerUids = [];

  const lockResult = await ctx.db.transaction(`rooms/${code}`, (cur) => {
    failure = null;
    playerUids = [];

    if (cur === null) {
      failure = ['not-found', 'Partie introuvable.', 'ROOM_NOT_FOUND'];
      return null;
    }

    if (cur.hostUid !== ctx.uid) {
      failure = [
        'permission-denied',
        "Seul l'hôte peut lancer la partie.",
        'NOT_HOST',
      ];
      return cur;
    }

    if (cur.status !== 'LOBBY') {
      failure = [
        'failed-precondition',
        'La partie a déjà commencé.',
        'ROOM_STARTED',
      ];
      return cur;
    }

    if (
      cur.startLock &&
      now - cur.startLock.at < START_LOCK_TTL_MS
    ) {
      failure = [
        'failed-precondition',
        'Le lancement de la partie est déjà en cours.',
        'START_IN_PROGRESS',
      ];
      return cur;
    }

    const players = playersSorted(cur);

    if (players.length < CFG.MIN_PLAYERS_TO_START) {
      failure = [
        'failed-precondition',
        'Il faut au moins 2 joueurs.',
        'NEED_TWO_PLAYERS',
      ];
      return cur;
    }

    if (players.some((p) => p.uid !== cur.hostUid && !p.ready)) {
      failure = [
        'failed-precondition',
        'Tous les joueurs doivent être prêts.',
        'NOT_ALL_READY',
      ];
      return cur;
    }

    playerUids = players.map((p) => p.uid);

    cur.startLock = {
      id: lockId,
      at: now,
      uid: ctx.uid,
    };

    cur.updatedAt = now;

    return cur;
  });

  if (failure) {
    throw new AppError(failure[0], failure[1], failure[2]);
  }

  if (!lockResult.committed || !playerUids.length) {
    throw new AppError(
      'failed-precondition',
      'Impossible de verrouiller le démarrage.',
      'START_LOCK_FAILED'
    );
  }

  // 2. Réserver une partie pour chaque joueur.
  // Seules les réservations créées par cet appel seront libérées en cas d'échec.
  const reservations = [];

  try {
    for (const uid of playerUids) {
      const reservation = await reserveOnlineGame(ctx, uid, code);

      reservations.push({
        uid,
        created: reservation.created,
        day: reservation.day,
      });
    }

    // 3. Passer la room à PLAYING uniquement si le verrou nous appartient.
    const seed = ctx.randomSeed();
    const startAt = now + CFG.LOBBY_COUNTDOWN_MS;

    failure = null;
    let committedStartAt = null;

    const startResult = await ctx.db.transaction(`rooms/${code}`, (cur) => {
      failure = null;

      if (cur === null) {
        failure = ['not-found', 'Partie introuvable.', 'ROOM_NOT_FOUND'];
        return null;
      }

      if (cur.status !== 'LOBBY') {
        failure = [
          'failed-precondition',
          'La partie a déjà commencé.',
          'ROOM_STARTED',
        ];
        return cur;
      }

      if (!cur.startLock || cur.startLock.id !== lockId) {
        failure = [
          'failed-precondition',
          'Le verrou de démarrage a expiré.',
          'START_LOCK_EXPIRED',
        ];
        return cur;
      }

      // Vérification finale : aucun joueur n'a quitté le lobby entre-temps.
      const currentPlayers = playersSorted(cur);

      if (
        currentPlayers.length !== playerUids.length ||
        currentPlayers.some((p) => !playerUids.includes(p.uid))
      ) {
        failure = [
          'failed-precondition',
          'La liste des joueurs a changé. Relancez la partie.',
          'ROOM_PLAYERS_CHANGED',
        ];
        return cur;
      }

      currentPlayers.forEach((player, index) => {
        cur.players[player.uid].playerIndex = index;
      });

      cur.status = 'PLAYING';
      cur.seed = seed;
      cur.startAt = startAt;
      cur.rulesVersion = CFG.RULES_VERSION;
      cur.updatedAt = now;

      delete cur.startLock;

      committedStartAt = startAt;

      return cur;
    });

    if (failure) {
      throw new AppError(failure[0], failure[1], failure[2]);
    }

    if (!startResult.committed) {
      throw new AppError(
        'failed-precondition',
        'Le démarrage de la partie a échoué.',
        'START_FAILED'
      );
    }

    return { startAt: committedStartAt };
  } catch (error) {
    // 4. En cas d'échec, libérer uniquement les réservations créées ici.
    for (const reservation of reservations) {
      if (reservation.created) {
        await releaseOnlineGame(
          ctx,
          reservation.uid,
          code,
          reservation.day
        );
      }
    }

    // Retirer le verrou uniquement s'il appartient encore à cet appel.
    await ctx.db.transaction(`rooms/${code}`, (cur) => {
      if (!cur || !cur.startLock || cur.startLock.id !== lockId) {
        return cur;
      }

      delete cur.startLock;
      cur.updatedAt = ctx.now();

      return cur;
    });

    throw error;
  }
}

module.exports = {
  createRoom, joinRoom, leaveRoom, setReady, startGame,
  // utilisés par les autres modules
  leaveRoomInternal, leaveCurrentRoom, createRoomWithFreeCode, playersSorted, checkRateLimit,
};
