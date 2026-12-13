const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// --- Stubs minimes des modules de production (pas encore implementes) ---
// On teste via injection : les modules seront requis apres creation des fichiers.
// Ce fichier doit echouer (RED) tant que configStore/stateStore/safePath
// n'existent pas ou ne se comportent pas comme attendu.

function freshRequire(rel) {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('backend' + path.sep + 'src')) delete require.cache[k];
  }
  return require(rel);
}

let tmpDir;
let configStore;
let stateStore;
let safePath;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-test-'));
  process.env.DATA_DIR = tmpDir;
  process.env.SYNC_DIR = path.join(tmpDir, 'sync');
  configStore = freshRequire('../src/configStore');
  stateStore = freshRequire('../src/stateStore');
  safePath = freshRequire('../src/safePath');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SYNC_DIR;
});

test('configStore: aucune config par defaut', () => {
  assert.equal(configStore.loadConfig(), null);
});

test('configStore: save puis load restitue la config', () => {
  const cfg = { sourcePath: '/Documents', targetSubdir: 'docs', includeDeleted: false };
  configStore.saveConfig(cfg);
  assert.deepEqual(configStore.loadConfig(), cfg);
});

test('configStore: save normalise les valeurs (trim, defauts)', () => {
  configStore.saveConfig({ sourcePath: '  /Photos  ', targetSubdir: '', includeDeleted: undefined });
  const loaded = configStore.loadConfig();
  assert.equal(loaded.sourcePath, '/Photos');
  assert.equal(loaded.targetSubdir, '');
  assert.equal(loaded.includeDeleted, false);
});

test('configStore: targetSubdir contenant ".." est nettoye', () => {
  configStore.saveConfig({ sourcePath: '/', targetSubdir: '../evil', includeDeleted: false });
  const loaded = configStore.loadConfig();
  assert.ok(!loaded.targetSubdir.includes('..'), 'targetSubdir ne doit pas contenir de ..');
});

test('configStore: fichier ecrit avec permissions 0600', () => {
  configStore.saveConfig({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  const file = path.join(tmpDir, 'config.json');
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('stateStore: etat initial vide', () => {
  const s = stateStore.loadState();
  assert.equal(s.deltaLink, null);
  assert.equal(s.lastRunAt, null);
  assert.deepEqual(s.lastStats, null);
});

test('stateStore: save/load roundtrip du deltaLink', () => {
  stateStore.updateState({ deltaLink: 'https://graph.example/delta-token' });
  assert.equal(stateStore.loadState().deltaLink, 'https://graph.example/delta-token');
});

test('stateStore: updateState fusionne sans ecraser les autres champs', () => {
  stateStore.updateState({ deltaLink: 'abc' });
  stateStore.updateState({ lastRunAt: '2026-01-01T00:00:00.000Z' });
  const s = stateStore.loadState();
  assert.equal(s.deltaLink, 'abc');
  assert.equal(s.lastRunAt, '2026-01-01T00:00:00.000Z');
});

test('safePath: joinSyncDir accepte un sous-chemin simple', () => {
  const base = path.join(tmpDir, 'sync');
  const out = safePath.joinSyncDir(base, 'Documents', 'rapport.pdf');
  assert.equal(out, path.join(base, 'Documents', 'rapport.pdf'));
});

test('safePath: joinSyncDir rejette ".." (traversal)', () => {
  const base = path.join(tmpDir, 'sync');
  assert.throws(() => safePath.joinSyncDir(base, '..', 'evil.txt'), /hors de|traversal|outside/i);
});

test('safePath: joinSyncDir rejette les chemins absolus', () => {
  const base = path.join(tmpDir, 'sync');
  assert.throws(() => safePath.joinSyncDir(base, '/etc/passwd'), /hors de|traversal|outside/i);
});

test('safePath: joinSyncDir nettoie les segments "." et slashs multiples', () => {
  const base = path.join(tmpDir, 'sync');
  const out = safePath.joinSyncDir(base, './a//b/./c.txt');
  assert.equal(out, path.join(base, 'a', 'b', 'c.txt'));
});

test('safePath: sanitizeSegment remplace les caracteres interdits', () => {
  // Caracteres problematiques sur certains FS / Windows : : * ? " < > |
  const out = safePath.sanitizeSegment('a:b*c?d"e<f>g|h');
  assert.ok(!/[:*?"<>|]/.test(out), 'aucun caractere interdit ne doit rester');
  assert.ok(out.length > 0);
});

test('safePath: isReservedName detecte les noms reserves Windows', () => {
  assert.equal(safePath.isReservedName('CON'), true);
  assert.equal(safePath.isReservedName('nul.txt'), true);
  assert.equal(safePath.isReservedName('rapport.pdf'), false);
});
