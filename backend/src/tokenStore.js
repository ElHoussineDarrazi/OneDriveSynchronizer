const fs = require('fs');
const path = require('path');

/**
 * Stockage persistant (JSON) des tokens Microsoft de l'utilisateur connecte.
 * Fichier : DATA_DIR/tokens.json (defaut : backend/data)
 *
 * Ecriture atomique via fichier temporaire + rename, permissions 0600.
 * Lecture tolerante : fichier absent ou corrompu => null (jamais d'exception).
 */

function dataDir() {
  return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}

function tokenFile() {
  return path.join(dataDir(), 'tokens.json');
}

function ensureDir() {
  var dir = dataDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadTokens() {
  try {
    var file = tokenFile();
    if (!fs.existsSync(file)) return null;
    var parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

function saveTokens(tokens) {
  ensureDir();
  var file = tokenFile();
  var tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch (e) { /* best effort (Windows) */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) { /* best effort */ }
}

function clearTokens() {
  try {
    var file = tokenFile();
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (e) {
    // ignore
  }
}

function isTokenExpired(tokens, skewMs) {
  if (!tokens || !tokens.expiresAt) return true;
  var skew = (typeof skewMs === 'number') ? skewMs : 60000;
  return Date.now() > tokens.expiresAt - skew;
}

module.exports = {
  loadTokens: loadTokens,
  saveTokens: saveTokens,
  clearTokens: clearTokens,
  isTokenExpired: isTokenExpired,
  DATA_DIR: dataDir(),
  dataDir: dataDir,
  tokenFile: tokenFile,
};
