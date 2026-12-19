'use strict';

const { reqCity } = require('./shared');

const MODULE_CLOUD_TIMEOUT_MS = 15 * 60_000;
const active = new Map();

function progressKey(req, id) {
  if (!/^[0-9a-f]{32}$/i.test(id || '')) return null;
  return JSON.stringify([reqCity(req), req.params.chr, req.params.mod, id]);
}

function moduleGenerationStatus(req, res) {
  req.quietPoll = true;
  res.set('Cache-Control', 'no-store');
  const state = active.get(progressKey(req, req.params.job));
  if (!state) return res.status(404).json({ error: 'Generation is not active' });
  res.json(state);
}

function trackModuleGeneration(req, res, generate) {
  const key = progressKey(req, req.get('X-Module-Generation'));
  const state = { phase: 'preparing' };
  if (key && !active.has(key)) {
    active.set(key, state);
    const remove = () => { if (active.get(key) === state) active.delete(key); };
    res.once('finish', remove);
    res.once('close', remove);
  }

  return async (gen, { progressStage = 'scenario', ...options }) => {
    const selectedModel = progressStage === 'locations' ? req.body?.locModel : req.body?.orModel;
    const pinned = gen.source === 'openrouter' && selectedModel === gen.model
      && typeof selectedModel === 'string' && selectedModel !== 'openrouter/free';
    try {
      return await generate(gen, {
        ...options,
        fallbackOR: pinned ? false : options.fallbackOR,
        cloudTimeoutMs: MODULE_CLOUD_TIMEOUT_MS,
        onAttempt(info) {
          Object.assign(state, info, { phase: 'waiting', step: progressStage });
        },
      });
    } finally {
      state.phase = 'processing';
    }
  };
}

module.exports = { MODULE_CLOUD_TIMEOUT_MS, moduleGenerationStatus, trackModuleGeneration };
