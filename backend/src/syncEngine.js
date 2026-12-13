const fs = require('fs');
const path = require('path');
const { joinSyncDir, assertInsideDir, splitRemotePath, sanitizeSegment } = require('./safePath');
const configStore = require('./configStore');
const stateStore = require('./stateStore');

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
 * - Suppressions distantes : appliquees seulement si `includeDeleted` = true.
 * - Tous les chemins distants sont nettoyes via safePath (anti-traversal).
 */

function defaultSyncDir() {
  return process.env.SYNC_DIR || path.join(__dirname, '..', 'sync');
}

function stateKeyFor(cfg) {
  return [cfg.sourcePath || '/', cfg.targetSubdir || '', cfg.includeDeleted ? '1' : '0'].join('|');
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

function sameSize(filePath, expectedSize) {
  try {
    var st = fs.statSync(filePath);
    return st.isFile() && expectedSize != null && st.size === expectedSize;
  } catch (e) {
    return false;
  }
}

function createEngine(deps) {
  deps = deps || {};
  var graphClient = deps.graphClient;
  var syncDir = deps.syncDir || defaultSyncDir();
  if (!graphClient) throw new Error('createEngine: graphClient requis');
  var running = false;

  function emit(onProgress, evt) {
    if (typeof onProgress === 'function') {
      try { onProgress(evt); } catch (e) { /* le listener ne doit pas casser le run */ }
    }
  }

  function isRunning() { return running; }
  function getSyncDir() { return syncDir; }

  /**
   * Lance un run de synchronisation.
   * @param {object} cfg      { sourcePath, targetSubdir, includeDeleted }
   * @param {object} [opts]   { onProgress(evt), forceFull?: boolean }
   * @returns {Promise<object>} stats { downloaded, skipped, deleted, errors, total, deltaLink }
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
    running = true;

    var stats = { downloaded: 0, skipped: 0, deleted: 0, errors: 0, total: 0 };
    var finalDeltaLink = null;
    var failures = [];

    try {
      fs.mkdirSync(syncDir, { recursive: true });
      var key = stateKeyFor(cfg);
      var state = stateStore.loadState();
      var initialLink = (!opts.forceFull && state.stateKey === key) ? state.deltaLink : null;

      emit(opts.onProgress, { phase: 'listing', message: 'Lecture des changements (' + cfg.sourcePath + ')…' });

      for await (const page of graphClient.getDeltaPages(cfg.sourcePath, initialLink)) {
        var items = page.value || [];
        stats.total += items.length;
        if (page.deltaLink) finalDeltaLink = page.deltaLink;

        for (const item of items) {
          try {
            await applyItem(item, cfg, stats, opts.onProgress, failures);
          } catch (itemErr) {
            stats.errors += 1;
            failures.push({ name: (item && item.name) || '?', message: itemErr.message });
            emit(opts.onProgress, { phase: 'error', name: (item && item.name) || null, message: itemErr.message });
          }
        }
      }

      var finishedAt = new Date().toISOString();
      stateStore.updateState({
        deltaLink: finalDeltaLink,
        stateKey: key,
        lastRunAt: finishedAt,
        lastStats: Object.assign({}, stats),
        lastErrors: failures.slice(0, 50),
      });

      emit(opts.onProgress, {
        phase: 'done',
        stats: Object.assign({}, stats),
        deltaLink: finalDeltaLink,
      });
      return Object.assign({}, stats, { deltaLink: finalDeltaLink, finishedAt: finishedAt });
    } finally {
      running = false;
    }
  }

  async function applyItem(item, cfg, stats, onProgress, failures) {
    var isDeleted = Boolean(item.deleted);
    var isFolder = Boolean(item.folder);
    var target = localTargetFor(cfg, syncDir, item);
    assertInsideDir(syncDir, target);

    if (isDeleted) {
      if (!cfg.includeDeleted) return;
      await deleteLocal(target, isFolder);
      stats.deleted += 1;
      emit(onProgress, { phase: 'delete', path: target });
      return;
    }

    if (isFolder) {
      await fs.promises.mkdir(target, { recursive: true });
      return;
    }

    var downloadUrl = item['@microsoft.graph.downloadUrl'];
    if (!downloadUrl) return; // rien a telecharger (ex. raccourci Graph)

    var expectedSize = item.size != null ? item.size : null;
    if (expectedSize != null && sameSize(target, expectedSize)) {
      stats.skipped += 1;
      emit(onProgress, { phase: 'skip', path: target, size: expectedSize });
      return;
    }

    emit(onProgress, { phase: 'download', path: target, size: expectedSize });
    await graphClient.downloadToStream(downloadUrl, target, expectedSize, syncDir);
    stats.downloaded += 1;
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
