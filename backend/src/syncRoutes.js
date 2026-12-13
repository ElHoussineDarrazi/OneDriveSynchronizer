const express = require('express');
const configStore = require('./configStore');
const stateStore = require('./stateStore');
const historyStore = require('./historyStore');

/**
 * Routes HTTP de la synchronisation OneDrive -> NAS.
 *
 *   GET  /api/sync/config         -> { config: {...} | null }
 *   POST /api/sync/config         -> persiste la config, renvoie { config }
 *   GET  /api/sync/status         -> { running, config, syncDir, lastRunAt, lastStats, lastErrors, hasDeltaLink, run }
 *   GET  /api/sync/history        -> { runs: [...] } (20 derniers runs)
 *   GET  /api/sync/events         -> flux SSE temps reel (snapshot + evenements)
 *   POST /api/sync/run            -> lance un run synchrone, renvoie { stats }
 *   POST /api/sync/run?async=1    -> lance en arriere-plan (202), progression via SSE
 *   POST /api/sync/cancel         -> annule le run en cours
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

/** Hub SSE simple (mono-processus) : diffuse snapshot + evenements a tous les clients. */
function createEventHub(engine) {
  var clients = new Set();
  return {
    broadcast: function (evt) {
      var payload = { type: 'event', event: evt, snapshot: safeSnapshot(engine) };
      var line = 'data: ' + JSON.stringify(payload) + '\n\n';
      clients.forEach(function (res) {
        try { res.write(line); } catch (e) { /* client parti */ }
      });
    },
    clients: clients,
    size: function () { return clients.size; },
  };
}

function safeSnapshot(engine) {
  try { return engine.getRunSnapshot(); } catch (e) { return null; }
}

function createSyncRouter(deps) {
  deps = deps || {};
  var engine = deps.engine;
  if (!engine) throw new Error('createSyncRouter: engine requis (SyncEngine)');
  var isConfigured = deps.isConfigured || function () { return true; };
  var hub = createEventHub(engine);
  var currentAbort = null; // AbortController du run async en cours

  var router = express.Router();

  function broadcast(evt) { hub.broadcast(evt); }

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
      run: safeSnapshot(engine),
    });
  });

  router.get('/history', function (req, res) {
    return res.json({ runs: historyStore.loadHistory() });
  });

  // Flux SSE temps reel : snapshot initial puis chaque evenement du moteur.
  router.get('/events', function (req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    hub.clients.add(res);
    var initial = { type: 'snapshot', snapshot: safeSnapshot(engine) };
    try { res.write('data: ' + JSON.stringify(initial) + '\n\n'); } catch (e) { /* ignore */ }
    var heartbeat = setInterval(function () {
      try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
    }, 15000);
    req.on('close', function () {
      clearInterval(heartbeat);
      hub.clients.delete(res);
    });
  });

  function resolveRunConfig(req) {
    var cfg = configStore.loadConfig() || (req.body && isPlainObject(req.body) ? configStore.normalizeConfig(req.body) : null);
    if (!cfg) cfg = { sourcePath: '/', targetSubdir: '', includeDeleted: false };
    return cfg;
  }

  function wantsAsync(req) {
    return req.query.async === '1' || req.query.async === 'true' ||
      (req.body && (req.body.async === true || req.body.async === '1'));
  }

  router.post('/run', async function (req, res) {
    if (!isConfigured()) {
      return res.status(503).json({ error: 'auth_not_configured' });
    }
    var cfg = resolveRunConfig(req);
    var forceFull = Boolean(req.body && req.body.forceFull);
    var asyncRun = wantsAsync(req);

    if (asyncRun) {
      if (engine.isRunning()) {
        return res.status(409).json({ error: 'already_running', detail: 'Synchronisation deja en cours' });
      }
      var controller = new AbortController();
      currentAbort = controller;
      var promise = engine.runOnce(cfg, {
        forceFull: forceFull,
        signal: controller.signal,
        onProgress: broadcast,
      });
      promise.then(function () {
        if (currentAbort === controller) currentAbort = null;
      }).catch(function (err) {
        if (err.code !== 'aborted') console.error('[sync] run async echoue :', err.message);
        if (currentAbort === controller) currentAbort = null;
      });
      return res.status(202).json({ started: true, running: true, config: cfg });
    }

    try {
      var stats = await engine.runOnce(cfg, { forceFull: forceFull, onProgress: broadcast });
      return res.json({ stats: stats, config: cfg });
    } catch (err) {
      if (err.code === 'already_running') {
        return res.status(409).json({ error: 'already_running', detail: err.message });
      }
      if (err.code === 'not_authenticated') {
        return res.status(401).json({ error: 'not_authenticated', detail: err.message });
      }
      if (err.code === 'aborted') {
        return res.status(200).json({ stats: safeSnapshot(engine) ? safeSnapshot(engine).stats : null, aborted: true, config: cfg });
      }
      console.error('[sync] run echoue :', err.message);
      return res.status(502).json({ error: 'sync_failed', detail: err.message });
    }
  });

  router.post('/cancel', function (req, res) {
    if (!engine.isRunning()) {
      return res.json({ cancelled: false, running: false });
    }
    if (currentAbort) {
      currentAbort.abort();
      return res.json({ cancelled: true, running: true });
    }
    // Run synchrone en cours (autre requete) : pas d'AbortController branche.
    return res.status(409).json({ error: 'not_cancellable', detail: 'Run synchrone en cours : relancez en mode async pour pouvoir annuler' });
  });

  router._hub = hub;
  return router;
}

module.exports = { createSyncRouter: createSyncRouter, validateConfigBody: validateConfigBody, createEventHub: createEventHub };
