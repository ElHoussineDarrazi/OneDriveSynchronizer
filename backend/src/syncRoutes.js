const express = require('express');
const configStore = require('./configStore');
const stateStore = require('./stateStore');

/**
 * Routes HTTP de la synchronisation OneDrive -> NAS.
 *
 *   GET  /api/sync/config         -> { config: {...} | null }
 *   POST /api/sync/config         -> persiste la config, renvoie { config }
 *   GET  /api/sync/status         -> { running, config, syncDir, lastRunAt, lastStats, lastErrors, hasDeltaLink }
 *   POST /api/sync/run            -> lance un run (synchrone pour le MVP), renvoie { stats }
 *   POST /api/sync/run?stream=1   -> (reserve, non implemente dans le MVP)
 *
 * Le moteur (SyncEngine) et le client Graph sont injectes par index.js
 * (tests : faux client en memoire, aucun appel Microsoft).
 */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateConfigBody(body) {
  if (!isPlainObject(body)) return 'Corps JSON invalide (objet attendu)';
  if (body.sourcePath != null && typeof body.sourcePath !== 'string') {
    return 'sourcePath doit etre une chaine de caracteres';
  }
  if (body.targetSubdir != null && typeof body.targetSubdir !== 'string') {
    return 'targetSubdir doit etre une chaine de caracteres';
  }
  if (body.includeDeleted != null && typeof body.includeDeleted !== 'boolean') {
    return 'includeDeleted doit etre un booleen';
  }
  if (typeof body.sourcePath === 'string' && body.sourcePath.indexOf('\0') !== -1) {
    return 'sourcePath invalide';
  }
  return null;
}

function createSyncRouter(deps) {
  deps = deps || {};
  var engine = deps.engine;
  if (!engine) throw new Error('createSyncRouter: engine requis (SyncEngine)');
  var isConfigured = deps.isConfigured || function () { return true; };

  var router = express.Router();

  router.get('/config', function (req, res) {
    return res.json({ config: configStore.loadConfig() });
  });

  router.post('/config', function (req, res) {
    var problem = validateConfigBody(req.body);
    if (problem) return res.status(400).json({ error: 'invalid_config', detail: problem });
    var saved = configStore.saveConfig({
      sourcePath: req.body.sourcePath,
      targetSubdir: req.body.targetSubdir,
      includeDeleted: req.body.includeDeleted,
    });
    return res.json({ config: saved });
  });

  router.get('/status', function (req, res) {
    var state = stateStore.loadState();
    return res.json({
      running: engine.isRunning(),
      config: configStore.loadConfig(),
      syncDir: engine.getSyncDir(),
      lastRunAt: state.lastRunAt || null,
      lastStats: state.lastStats || null,
      lastErrors: state.lastErrors || [],
      hasDeltaLink: Boolean(state.deltaLink),
    });
  });

  router.post('/run', async function (req, res) {
    if (!isConfigured()) {
      return res.status(503).json({ error: 'auth_not_configured' });
    }
    var cfg = configStore.loadConfig() || (req.body && isPlainObject(req.body) ? configStore.normalizeConfig(req.body) : null);
    if (!cfg) cfg = { sourcePath: '/', targetSubdir: '', includeDeleted: false };
    var forceFull = Boolean(req.body && req.body.forceFull);
    try {
      var stats = await engine.runOnce(cfg, { forceFull: forceFull });
      return res.json({ stats: stats, config: cfg });
    } catch (err) {
      if (err.code === 'already_running') {
        return res.status(409).json({ error: 'already_running', detail: err.message });
      }
      if (err.code === 'not_authenticated') {
        return res.status(401).json({ error: 'not_authenticated', detail: err.message });
      }
      console.error('[sync] run echoue :', err.message);
      return res.status(502).json({ error: 'sync_failed', detail: err.message });
    }
  });

  return router;
}

module.exports = { createSyncRouter: createSyncRouter, validateConfigBody: validateConfigBody };
