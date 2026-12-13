const fs = require('fs');
const path = require('path');

/**
 * Protection anti "path traversal" pour les chemins distants OneDrive.
 *
 * Les noms de fichiers/dossiers viennent de Microsoft Graph (donc d'un tiers) :
 * on ne doit JAMAIS les utiliser tels quels pour ecrire sur le NAS.
 * - sanitizeSegment() neutralise les caracteres interdits / de controle.
 * - joinSyncDir() construit un chemin ABSOLU sous la racine de synchro et
 *   rejette toute tentative de sortie (.., chemin absolu, separateur exotique).
 */

var RESERVED = {
  CON: 1, PRN: 1, AUX: 1, NUL: 1,
  COM1: 1, COM2: 1, COM3: 1, COM4: 1, COM5: 1, COM6: 1, COM7: 1, COM8: 1, COM9: 1,
  LPT1: 1, LPT2: 1, LPT3: 1, LPT4: 1, LPT5: 1, LPT6: 1, LPT7: 1, LPT8: 1, LPT9: 1,
};

function isReservedName(name) {
  if (!name) return false;
  var base = String(name).split('.')[0].toUpperCase();
  return Boolean(RESERVED[base]);
}

function sanitizeSegment(segment) {
  var s = String(segment == null ? '' : segment);
  // Supprime les caracteres de controle puis remplace ceux interdits sur NTFS/FAT.
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/[\\/:*?"<>|]/g, '_');
  // Evite les segments "." / ".." / vides et les points/espaces finaux (Windows).
  s = s.replace(/^\.+/, '').replace(/\s+$/, '').replace(/\.+$/, '');
  if (!s) s = '_';
  if (isReservedName(s)) s = '_' + s;
  return s;
}

function splitRemotePath(remotePath) {
  if (!remotePath) return [];
  return String(remotePath)
    .replace(/\\/g, '/')
    .split('/')
    .map(function (seg) { return seg.trim(); })
    .filter(function (seg) { return seg.length > 0 && seg !== '.'; });
}

/**
 * Construit le chemin local correspondant a un chemin distant relatif,
 * en s'assurant qu'il reste STRICTEMENT sous `baseDir`.
 * Accepte un ou plusieurs arguments (chaine, tableau de segments, ou
 * plusieurs chaines). Leve une erreur si un segment vaut ".." ou si un
 * argument est un chemin absolu ("/...", "\\...", "C:\\...").
 */
function joinSyncDir(baseDir) {
  var args = Array.prototype.slice.call(arguments, 1);
  var base = path.resolve(baseDir);

  var rawSegments = [];
  args.forEach(function (arg) {
    if (Array.isArray(arg)) {
      arg.forEach(function (seg) { rawSegments.push(String(seg)); });
      return;
    }
    var s = String(arg == null ? '' : arg);
    if (/^[a-zA-Z]:[\\/]/.test(s) || s.charAt(0) === '/' || s.charAt(0) === '\\') {
      throw new Error('Chemin distant hors de la racine de synchronisation (chemin absolu) : ' + s);
    }
    s.replace(/\\/g, '/').split('/').forEach(function (seg) { rawSegments.push(seg); });
  });

  var cleaned = [];
  rawSegments.forEach(function (seg) {
    if (seg === '..') {
      throw new Error('Chemin distant hors de la racine de synchronisation (traversal) : ' + seg);
    }
    if (seg === '' || seg === '.') return;
    cleaned.push(sanitizeSegment(seg));
  });

  var target = path.resolve.apply(null, [base].concat(cleaned));

  var rel = path.relative(base, target);
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('Chemin distant hors de la racine de synchronisation');
  }
  return target;
}

function assertInsideDir(baseDir, targetPath) {
  var base = path.resolve(baseDir);
  var target = path.resolve(targetPath);
  var rel = path.relative(base, target);
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('Chemin hors de la racine de synchronisation : ' + targetPath);
  }
  return target;
}

module.exports = {
  sanitizeSegment: sanitizeSegment,
  isReservedName: isReservedName,
  splitRemotePath: splitRemotePath,
  joinSyncDir: joinSyncDir,
  assertInsideDir: assertInsideDir,
};
