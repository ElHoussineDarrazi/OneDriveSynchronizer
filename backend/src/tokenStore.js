const fs = require('fs');
const path = require('path');

/**
 * Stockage persistant (JSON) des tokens Microsoft de l'utilisateur connecte.
 * Fichier : DATA_DIR/tokens.json (defaut : backend/data)
 */
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'tokens.json');

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadTokens() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return null;
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function saveTokens(tokens) {
  ensureDir();
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
}

function clearTokens() {
  try {
    if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
  } catch {
    // ignore
  }
}

function isTokenExpired(tokens, skewMs) {
  if (!tokens || !tokens.expiresAt) return true;
  var skew = (typeof skewMs === 'number') ? skewMs : 60000;
  return Date.now() > tokens.expiresAt - skew;
}

module.exports = { loadTokens: loadTokens, saveTokens: saveTokens, clearTokens: clearTokens, isTokenExpired: isTokenExpired, DATA_DIR: DATA_DIR };
