const fs = require('fs');
const path = require('path');
const { sanitizeSegment, splitRemotePath } = require('./safePath');

/**
 * Configuration de synchronisation persistee (DATA_DIR/config.json, mode 0600).
 * Forme : { sourcePath: "/Documents", targetSubdir: "docs", includeDeleted: false }
 *
 * - sourcePath      : chemin OneDrive a partir duquel synchroniser ("/" = racine)
 * - targetSubdir    : sous-dossier (relatif, nettoye) sous SYNC_DIR. Vide = racine SYNC_DIR.
 * - includeDeleted  : si true, les suppressions distantes sont appliquees en local.
 */

function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}

function configFile() {
  return path.join(dataDir(), 'config.json');
}

function normalizeTargetSubdir(value) {
  if (!value) return '';
  var segments = splitRemotePath(String(value))
    .filter(function (s) { return s !== '..'; })
    .map(sanitizeSegment);
  return segments.join('/');
}

function normalizeSourcePath(value) {
  var s = String(value == null ? '' : value).replace(/\\/g, '/').trim();
  if (!s) return '/';
  if (s.charAt(0) !== '/') s = '/' + s;
  // Retire les slashs finaux multiples (on garde "/" pour la racine).
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    sourcePath: normalizeSourcePath(raw.sourcePath),
    targetSubdir: normalizeTargetSubdir(raw.targetSubdir),
    includeDeleted: Boolean(raw.includeDeleted),
  };
}

function loadConfig() {
  try {
    var file = configFile();
    if (!fs.existsSync(file)) return null;
    return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    return null;
  }
}

function saveConfig(cfg) {
  var normalized = normalizeConfig(cfg) || { sourcePath: '/', targetSubdir: '', includeDeleted: false };
  var dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
  return normalized;
}

module.exports = {
  loadConfig: loadConfig,
  saveConfig: saveConfig,
  normalizeConfig: normalizeConfig,
  normalizeSourcePath: normalizeSourcePath,
  normalizeTargetSubdir: normalizeTargetSubdir,
};
