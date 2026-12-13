const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { joinSyncDir, assertInsideDir, splitRemotePath } = require('./safePath');
const configStore = require('./configStore');
const stateStore = require('./stateStore');
const historyStore = require('./historyStore');

/**
 * Moteur de synchronisation OneDrive (Graph delta) -> dossier local (NAS).
 *
 * Principe :
 * - On requete le delta Graph du dossier source (GET .../delta). Chaque
 *   entree (fichier/dossier/suppression) est appliquee en local.
 * - Telechargement : fichier "<dest>.part" puis rename atomique ; on saute
 *   les fichiers dont la taille locale est deja egale a la taille distante
 *   (skip rapide, suffisant pour un MVP mono-utilisateur). La presence du
 *   deltaLink persiste entre les runs (stateStore) evite les rescans complets.
 *   IMPORTANT : le delta Graph ne fournit PAS `@microsoft.graph.downloadUrl`
 *   sur les items (ce champ n'apparait que sur un GET unitaire). Le moteur
 *   resout donc l'URL par l'id de l'item (`downloadById` /
 *   `getDownloadUrl` + `downloadToStream`), avec repli sur le downloadUrl
 *   inline quand il est present (compatibilite / fakes de test).
 * - Un fichier qu'on ne sait pas telecharger n'est JAMAIS ignore en silence :
 *   il compte en erreur, un evenement `error` est emis, et le deltaLink
 *   n'est pas avance (le run suivant retentera). Seuls les raccourcis Graph
 *   (`remoteItem`, sans facet `file`) sont ignores silencieusement.
 * - Etat versionne (`v2|...`) : les tokens delta persistes par l'ancien
 *   moteur (qui perdait tous les fichiers) sont invalides -> rescan complet
 *   automatique au premier run apres correctif.
 * - Suppressions distantes : appliquees seulement si `includeDeleted` = true.
 * - Tous les chemins distants sont nettoyes via safePath (anti-traversal).
 *
 * Temps reel (UX avancee) :
 * - `getRunSnapshot()` expose l'etat courant du run (ou le dernier termine) :
 *   phase, compteurs, totaux (fichiers + octets) connus des le listing delta,
 *   fichier courant avec octets telecharges, vitesse, duree ecoulee.
 * - Les evenements emis via opts.onProgress sont enrichis :
 *   start/listing/progress/download/skip/delete/error/done/aborted,
 *   chacun portant un snapshot leger (stats + currentFile) pour le SSE.
 * - `opts.signal` (AbortSignal) permet d'annuler un run en cours proprement :
 *   le run se termine avec phase 'aborted' (stats partielles conservees),
 *   l'historique est journalise et le deltaLink N'EST PAS avance.
 */

function defaultSyncDir() {
  return process.env.SYNC_DIR || path.join(__dirname, '..', 'sync');
}

function stateKeyFor(cfg) {
  // v2 : invalide les deltaLink persistes par l'ancien moteur buggue (qui
  // ignorait tous les fichiers du delta). Le premier run apres correctif
  // repart donc en scan complet et recupere les fichiers perdus.
  return ['v2', cfg.sourcePath || '/', cfg.targetSubdir || '', cfg.includeDeleted ? '1' : '0'].join('|');
}

function parentSegmentsOf(item) {
  // parentReference.path a la forme "/drive/root:/Documents/Sous-dossier".
  var parentPath = '';
  if (item && item.parentReference && item.parentReference.path) {
    var raw = String(item.parentReference.path);
    var marker = ':/';
    var idx = raw.indexOf(marker);
    if (idx >= 0) parentPath = raw.slice(idx + 1); // garde le "/" initial
    else parentPath = raw;
  }
  return splitRemotePath(parentPath);
}

function remoteRelativePath(item, sourcePath) {
  // Semantique du MVP : MIROIR du chemin OneDrive complet.
  // Le chemin distant complet (dossier parent + nom) est reproduit tel quel
  // sous SYNC_DIR[/targetSubdir] : source "/Documents" + fichier "doc.txt"
  // -> SYNC_DIR/Documents/doc.txt. Aucun prefixe n'est retire : le endpoint
  // delta est deja borne au dossier source, donc tout reste coherent.
  void sourcePath;
  var segments = parentSegmentsOf(item);
  var name = item && item.name ? String(item.name) : '';
  if (name) segments.push(name);
  return segments;
}

function localTargetFor(cfg, syncDir, item) {
  var relSegments = remoteRelativePath(item, cfg.sourcePath);
  var segments = [];
  if (cfg.targetSubdir) segments = segments.concat(splitRemotePath(cfg.targetSubdir));
  segments = segments.concat(relSegments);
  return joinSyncDir.apply(null, [syncDir].concat(segments.length ? [segments] : []));
}

function remotePathFor(item) {
  var segments = remoteRelativePath(item, '/');
  return '/' + segments.join('/');
}

function sameSize(filePath, expectedSize) {
  try {
    var st = fs.statSync(filePath);
    return st.isFile() && expectedSize != null && st.size === expectedSize;
  } catch (e) {
    return false;
  }
}

function abortedError() {
  var err = new Error('Synchronisation arretee par l\'utilisateur');
  err.code = 'aborted';
  return err;
}

function isAbortedError(err, signal) {
  if (err && err.code === 'aborted') return true;
  if (err && err.name === 'AbortError') return true;
  return Boolean(signal && signal.aborted);
}

function emptySnapshot() {
  return {
    runId: null,
    running: false,
    phase: 'idle',
    startedAt: null,
    elapsedMs: 0,
    durationMs: null,
    config: null,
    stats: { downloaded: 0, skipped: 0, deleted: 0, errors: 0, processed: 0, total: 0, totalBytes: 0 },
    currentFile: null,
    bytesDownloaded: 0,
    speedBps: 0,
    aborted: false,
  };
}

function createEngine(deps) {
  deps = deps || {};
  var graphClient = deps.graphClient;
  var syncDir = deps.syncDir || defaultSyncDir();
  if (!graphClient) throw new Error('createEngine: graphClient requis');
  var running = false;
  var current = emptySnapshot();
  var last = null;

  function isRunning() { return running; }
  function getSyncDir() { return syncDir; }

  function snapshotStats() {
    return {
      downloaded: current.stats.downloaded,
      skipped: current.stats.skipped,
      deleted: current.stats.deleted,
      errors: current.stats.errors,
      processed: current.stats.processed,
      total: current.stats.total,
      totalBytes: current.stats.totalBytes,
    };
  }

  function computeSpeed() {
    if (!current.startedAtEpoch || current.bytesDownloaded <= 0) return 0;
    var elapsed = (Date.now() - current.startedAtEpoch) / 1000;
    if (elapsed <= 0) return 0;
    return Math.round(current.bytesDownloaded / Math.max(elapsed, 0.5));
  }

  function getRunSnapshot() {
    var base = running ? current : (last || current);
    var elapsedMs = base.startedAtEpoch
      ? (running ? Date.now() - base.startedAtEpoch : (base.durationMs || 0))
      : 0;
    return {
      runId: base.runId,
      running: running,
      phase: base.phase,
      startedAt: base.startedAt,
      elapsedMs: elapsedMs,
      durationMs: base.durationMs,
      config: base.config,
      stats: Object.assign({}, base.stats),
      totalBytes: (base.stats && base.stats.totalBytes) || 0,
      currentFile: base.currentFile ? Object.assign({}, base.currentFile) : null,
      bytesDownloaded: base.bytesDownloaded || 0,
      speedBps: running ? computeSpeed() : (base.speedBps || 0),
      aborted: Boolean(base.aborted),
    };
  }

  function emit(onProgress, evt) {
    var enriched = Object.assign({}, evt, {
      snapshot: (function () {
        try { return getRunSnapshot(); } catch (e) { return null; }
      })(),
    });
    if (typeof onProgress === 'function') {
      try { onProgress(enriched); } catch (e) { /* le listener ne doit pas casser le run */ }
    }
    return enriched;
  }

  /**
   * Lance un run de synchronisation.
   * @param {object} cfg      { sourcePath, targetSubdir, includeDeleted }
   * @param {object} [opts]   { onProgress(evt), forceFull?: boolean, signal?: AbortSignal }
   * @returns {Promise<object>} stats { downloaded, skipped, deleted, errors, total, totalBytes, deltaLink, durationMs, aborted }
   */
  async function runOnce(cfgInput, opts) {
    opts = opts || {};
    if (running) {
      var err = new Error('Synchronisation deja en cours');
      err.code = 'already_running';
      throw err;
    }
    var cfg = configStore.normalizeConfig(cfgInput) || {
      sourcePath: '/', targetSubdir: '', includeDeleted: false,
    };
    if (opts.signal && opts.signal.aborted) throw abortedError();

    running = true;
    var runId = crypto.randomBytes(8).toString('hex');
    var startedAt = new Date().toISOString();
    var startedAtEpoch = Date.now();
    var failures = [];
    var finalDeltaLink = null;
    var aborted = false;

    current = {
      runId: runId,
      phase: 'listing',
      startedAt: startedAt,
      startedAtEpoch: startedAtEpoch,
      durationMs: null,
      config: Object.assign({}, cfg),
      stats: { downloaded: 0, skipped: 0, deleted: 0, errors: 0, processed: 0, total: 0, totalBytes: 0 },
      currentFile: null,
      bytesDownloaded: 0,
      speedBps: 0,
      aborted: false,
    };

    function onAbort() { /* le flag est lu entre chaque item / pendant les telechargements */ }

    try {
      fs.mkdirSync(syncDir, { recursive: true });
      var key = stateKeyFor(cfg);
      var state = stateStore.loadState();
      var initialLink = (!opts.forceFull && state.stateKey === key) ? state.deltaLink : null;

      emit(opts.onProgress, {
        phase: 'start', runId: runId, startedAt: startedAt,
        message: 'Lecture des changements (' + cfg.sourcePath + ')…',
      });
      emit(opts.onProgress, { phase: 'listing', message: 'Lecture des changements (' + cfg.sourcePath + ')…' });

      for await (const page of graphClient.getDeltaPages(cfg.sourcePath, initialLink)) {
        if (opts.signal && opts.signal.aborted) throw abortedError();
        var items = page.value || [];
        current.stats.total += items.length;
        // Totaux connus des le listing : somme des tailles fichiers de la page.
        for (const it of items) {
          if (!it.folder && !it.deleted && it.size != null) current.stats.totalBytes += it.size;
        }
        emit(opts.onProgress, { phase: 'listing', message: current.stats.total + ' element(s) a traiter…' });
        if (page.deltaLink) finalDeltaLink = page.deltaLink;

        for (const item of items) {
          if (opts.signal && opts.signal.aborted) throw abortedError();
          try {
            await applyItem(item, cfg, opts, failures);
          } catch (itemErr) {
            if (isAbortedError(itemErr, opts.signal)) throw abortedError();
            current.stats.errors += 1;
            failures.push({ name: (item && item.name) || '?', message: itemErr.message });
            emit(opts.onProgress, { phase: 'error', name: (item && item.name) || null, path: safeRemotePath(item), message: itemErr.message });
          } finally {
            current.stats.processed += 1;
          }
        }
      }

      var durationMs = Date.now() - startedAtEpoch;
      current.phase = 'done';
      current.durationMs = durationMs;
      current.speedBps = computeSpeed();
      current.currentFile = null;

      // Ne JAMAIS avancer le deltaLink si des items ont echoue : sinon les
      // fichiers ignores seraient perdus jusqu'au prochain rescan complet.
      // Le jeton conserve est celui du debut de run (reprise sans perte).
      if (failures.length > 0 && !opts.forceFull) {
        emit(opts.onProgress, {
          phase: 'listing',
          message: failures.length + ' fichier(s) en erreur : jeton delta conserve, le prochain run retentera.',
        });
        finalDeltaLink = initialLink;
      }

      stateStore.updateState({
        deltaLink: finalDeltaLink,
        stateKey: key,
        lastRunAt: new Date().toISOString(),
        lastStats: snapshotStats(),
        lastErrors: failures.slice(0, 50),
      });
      historyStore.appendRun({
        runId: runId, startedAt: startedAt, finishedAt: new Date().toISOString(),
        durationMs: durationMs, sourcePath: cfg.sourcePath, targetSubdir: cfg.targetSubdir,
        includeDeleted: cfg.includeDeleted, aborted: false,
        stats: snapshotStats(), errors: failures.slice(0, 50),
      });

      var doneStats = Object.assign({}, snapshotStats(), {
        deltaLink: finalDeltaLink, finishedAt: new Date().toISOString(), durationMs: durationMs, aborted: false,
      });
      emit(opts.onProgress, { phase: 'done', stats: doneStats, durationMs: durationMs, deltaLink: finalDeltaLink });
      last = Object.assign({}, current);
      return doneStats;
    } catch (runErr) {
      if (isAbortedError(runErr, opts.signal)) {
        aborted = true;
        var durationMs2 = Date.now() - startedAtEpoch;
        current.phase = 'aborted';
        current.durationMs = durationMs2;
        current.aborted = true;
        current.speedBps = computeSpeed();
        current.currentFile = null;
        historyStore.appendRun({
          runId: runId, startedAt: startedAt, finishedAt: new Date().toISOString(),
          durationMs: durationMs2, sourcePath: cfg.sourcePath, targetSubdir: cfg.targetSubdir,
          includeDeleted: cfg.includeDeleted, aborted: true,
          stats: snapshotStats(), errors: failures.slice(0, 50),
        });
        emit(opts.onProgress, { phase: 'aborted', durationMs: durationMs2, message: 'Synchronisation arretee' });
        last = Object.assign({}, current);
        return Object.assign({}, snapshotStats(), {
          deltaLink: null, finishedAt: new Date().toISOString(), durationMs: durationMs2, aborted: true,
        });
      }
      throw runErr;
    } finally {
      running = false;
      void onAbort;
    }
  }

  function safeRemotePath(item) {
    try { return remotePathFor(item); } catch (e) { return null; }
  }

  async function applyItem(item, cfg, opts, failures) {
    var isDeleted = Boolean(item.deleted);
    var isFolder = Boolean(item.folder);
    var target = localTargetFor(cfg, syncDir, item);
    assertInsideDir(syncDir, target);
    var remotePath = safeRemotePath(item);
    var name = item && item.name ? String(item.name) : null;

    if (isDeleted) {
      if (!cfg.includeDeleted) return;
      current.currentFile = { name: name, path: remotePath, kind: 'delete', size: null, bytesDownloaded: 0 };
      await deleteLocal(target, isFolder);
      current.stats.deleted += 1;
      emit(opts && opts.onProgress, { phase: 'delete', path: remotePath, localPath: target, name: name });
      current.currentFile = null;
      return;
    }

    if (isFolder) {
      await fs.promises.mkdir(target, { recursive: true });
      return;
    }

    // Raccourcis Graph ("remoteItem", pas de facet file/folder) : rien a
    // telecharger, ignore silencieusement (comportement voulu, documente).
    if (!item.file && !item.folder && item.remoteItem) {
      return;
    }

    var expectedSize = item.size != null ? item.size : null;
    if (expectedSize != null && sameSize(target, expectedSize)) {
      current.stats.skipped += 1;
      emit(opts && opts.onProgress, { phase: 'skip', path: remotePath, localPath: target, name: name, size: expectedSize });
      return;
    }

    current.currentFile = {
      name: name, path: remotePath, kind: 'file',
      size: expectedSize, bytesDownloaded: 0,
    };
    emit(opts && opts.onProgress, { phase: 'download', path: remotePath, localPath: target, name: name, size: expectedSize });

    var onBytes = function (p) {
      if (current.currentFile) current.currentFile.bytesDownloaded = p.bytesDownloaded;
      // bytesDownloaded du run = somme des fichiers termines + courant.
      emit(opts && opts.onProgress, {
        phase: 'progress', path: remotePath, localPath: target, name: name,
        size: expectedSize, bytesDownloaded: p.bytesDownloaded, totalBytes: p.totalBytes,
      });
    };
    var beforeBytes = sumCompletedBytes();
    await downloadResolved(item, target, expectedSize, onBytes);
    current.bytesDownloaded = beforeBytes + (expectedSize || 0);
    current.stats.downloaded += 1;
    current.currentFile = null;
  }

  /**
   * Telecharge un fichier delta en resolvant son URL :
   * 1) `downloadById(id, ...)` quand le client le fournit (cas reel Graph :
   *    le delta ne contient pas de downloadUrl) ;
   * 2) sinon `getDownloadUrl(id)` + `downloadToStream(url, ...)` ;
   * 3) sinon le `@microsoft.graph.downloadUrl` inline quand il est present
   *    (compatibilite anciens fakes / reponses unitaires).
   * Le delta contient toujours `id` + `file` : si aucune de ces voies n'est
   * disponible, on leve une erreur EXPLICITE (comptee + journalisee par le
   * run) au lieu d'ignorer le fichier en silence — c'etait le bug historique.
   */
  async function downloadResolved(item, target, expectedSize, onBytes) {
    var itemId = item && item.id ? String(item.id) : null;
    var onProgress = typeof onBytes === 'function' ? onBytes : null;
    if (typeof graphClient.downloadById === 'function' && itemId) {
      return graphClient.downloadById(itemId, target, expectedSize, syncDir, onProgress);
    }
    if (typeof graphClient.getDownloadUrl === 'function' && itemId) {
      var resolvedUrl = await graphClient.getDownloadUrl(itemId);
      return graphClient.downloadToStream(resolvedUrl, target, expectedSize, syncDir, onProgress);
    }
    var inlineUrl = item && item['@microsoft.graph.downloadUrl'];
    if (inlineUrl) {
      return graphClient.downloadToStream(inlineUrl, target, expectedSize, syncDir, onProgress);
    }
    if (typeof graphClient.downloadToStream === 'function') {
      // Client minimal sans resolution par id ni downloadUrl inline : rien
      // de telechargeable -> erreur visible immediatement (pas de perte).
      throw new Error(
        'URL de telechargement introuvable pour "' + ((item && item.name) || '?') + '" ' +
        '(item delta sans downloadUrl et client Graph sans downloadById/getDownloadUrl)'
      );
    }
    throw new Error('Client Graph incapable de telecharger "' + ((item && item.name) || '?') + '"');
  }

  function sumCompletedBytes() {
    // Octets des fichiers deja termines : on les deduit de bytesDownloaded courant
    // moins le fichier en cours. Approximation simple et stable pour le MVP.
    return Math.max(0, (current.bytesDownloaded || 0) - ((current.currentFile && current.currentFile.bytesDownloaded) || 0));
  }

  async function deleteLocal(target, isFolderHint) {
    try {
      var st = await fs.promises.lstat(target);
      if (st.isDirectory()) {
        await fs.promises.rm(target, { recursive: true, force: true });
      } else {
        await fs.promises.unlink(target);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  return {
    runOnce: runOnce,
    isRunning: isRunning,
    getSyncDir: getSyncDir,
    getRunSnapshot: getRunSnapshot,
    // exposes pour les tests / debug
    _remoteRelativePath: remoteRelativePath,
    _localTargetFor: localTargetFor,
    _stateKeyFor: stateKeyFor,
  };
}

module.exports = {
  createEngine: createEngine,
  remoteRelativePath: remoteRelativePath,
  localTargetFor: localTargetFor,
  stateKeyFor: stateKeyFor,
  defaultSyncDir: defaultSyncDir,
};
