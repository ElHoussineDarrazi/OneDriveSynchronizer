const fs = require('fs');
const path = require('path');

/**
 * Etat de synchronisation persistant (DATA_DIR/state.json, mode 0600).
 *
 * - deltaLink : URL de reprise renvoyee par Microsoft Graph (@microsoft.graph.deltaLink).
 *               Vide/null = premier run (scan complet via delta sans parametre).
 * - lastRunAt : horodatage ISO du dernier run TERMINE (succes ou partiel).
 * - lastStats : compteur du dernier run { downloaded, skipped, deleted, errors, total }.
 *
 * Le deltaLink est lie a (compte, dossier source) : SyncEngine le reinvalide
 * si la configuration change (sourcePath / targetSubdir / includeDeleted).
 */

function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}

function stateFile() {
  return path.join(dataDir(), 'state.json');
}

function emptyState() {
  return {
    deltaLink: null,
    stateKey: null,
    lastRunAt: null,
    lastStats: null,
  };
}

function loadState() {
  try {
    var file = stateFile();
    if (!fs.existsSync(file)) return emptyState();
    var parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.assign(emptyState(), parsed || {});
  } catch (e) {
    return emptyState();
  }
}

function saveState(state) {
  var dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  return state;
}

/** Fusionne `patch` dans l'etat courant et persiste. Retourne le nouvel etat. */
function updateState(patch) {
  var current = loadState();
  if (patch && typeof patch === 'object') {
    Object.keys(patch).forEach(function (k) { current[k] = patch[k]; });
  }
  return saveState(current);
}

function clearState() {
  try {
    var file = stateFile();
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (e) {
    /* ignore */
  }
  return emptyState();
}

module.exports = {
  loadState: loadState,
  saveState: saveState,
  updateState: updateState,
  clearState: clearState,
  emptyState: emptyState,
};
