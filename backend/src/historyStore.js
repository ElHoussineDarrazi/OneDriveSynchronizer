const fs = require('fs');
const path = require('path');

/**
 * Historique des runs de synchronisation (DATA_DIR/history.json, mode 0600).
 *
 * Plafond : 20 derniers runs (les plus anciens sortent). Chaque entree :
 * { runId, startedAt, finishedAt, durationMs, sourcePath, targetSubdir,
 *   includeDeleted, aborted, stats { downloaded, skipped, deleted, errors, total, totalBytes },
 *   errors: [{ name, message }] (max 50) }
 */

var MAX_RUNS = 20;

function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}

function historyFile() {
  return path.join(dataDir(), 'history.json');
}

function loadHistory() {
  try {
    var file = historyFile();
    if (!fs.existsSync(file)) return [];
    var parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed;
  } catch (e) {
    return [];
  }
}

function saveHistory(runs) {
  var dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  var capped = (runs || []).slice(-MAX_RUNS);
  fs.writeFileSync(historyFile(), JSON.stringify(capped, null, 2) + '\n', { mode: 0o600 });
  return capped;
}

function appendRun(entry) {
  var runs = loadHistory();
  runs.push(entry);
  return saveHistory(runs);
}

module.exports = {
  loadHistory: loadHistory,
  saveHistory: saveHistory,
  appendRun: appendRun,
  MAX_RUNS: MAX_RUNS,
};
