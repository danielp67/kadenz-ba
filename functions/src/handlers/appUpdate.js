'use strict';

/**
 * Lit appConfig/update_message et indique si ce client doit être mis à jour.
 */
async function getUpdateInfo(ctx, clientVersion) {
  const cfg = await ctx.db.get('appConfig/update_message');

  const none = { required: false };

  if (!cfg || typeof cfg !== 'object') return none;

  const enabled = cfg.enabled === true || cfg.enabled === 'true';
  const latest = Number(cfg.latest_version);
  const current = Number(clientVersion);

  if (!enabled || !Number.isFinite(latest) || !Number.isFinite(current)) {
    return none;
  }

  if (latest <= current) return none;

  const mandatory = cfg.mandatory === true || cfg.mandatory === 'true';

  return {
    required: true,
    mandatory,
    latestVersion: latest,
    title: cfg.title || null,
    message: cfg.message || null,
    buttonLabel: cfg.button_label || null,
    actionUrl: cfg.action_url || null,
  };
}

module.exports = { getUpdateInfo };