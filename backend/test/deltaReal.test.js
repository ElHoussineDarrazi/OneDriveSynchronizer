const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Regression : le delta Microsoft Graph ne renvoie PAS
 * `@microsoft.graph.downloadUrl` sur les items (ce champ n'apparait que sur
 * un GET unitaire d'item). L'ancien moteur ignorait alors silencieusement
 * TOUS les fichiers : seuls les dossiers etaient crees, downloaded=0,
 * errors=0, et le deltaLink etait avance (fichiers perdus definitivement).
 *
 * Ces tests modelisent le delta REEL : items `file`/`folder` avec `id`,
 * `size`, `parentReference.path`, SANS downloadUrl. Le moteur doit resoudre
 * l'URL de telechargement via le client Graph (par id), telecharger les
 * fichiers, et ne jamais ignorer un fichier en silence.
 */

function freshRequire(rel) {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('backend' + path.sep + 'src')) delete require.cache[k];
  }
  return require(rel);
}

let tmpDir;
let syncRoot;
let engineMod;
let stateStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-delta-real-'));
  syncRoot = path.join(tmpDir, 'sync');
  fs.mkdirSync(syncRoot, { recursive: true });
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.SYNC_DIR = syncRoot;
  engineMod = freshRequire('../src/syncEngine');
  stateStore = freshRequire('../src/stateStore');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SYNC_DIR;
});

function writeSized(destPath, size, url) {
  return fs.promises.mkdir(path.dirname(destPath), { recursive: true }).then(() => {
    let data = 'content-of:' + url;
    if (size != null) {
      if (data.length < size) data += '.'.repeat(size - data.length);
      else data = data.slice(0, size);
    }
    return fs.promises.writeFile(destPath, data);
  });
}

/** Faux client Graph "reel" : aucun downloadUrl dans le delta, resolution par id. */
function makeRealGraph(opts) {
  const calls = { downloadById: [], downloadToStream: [], getDownloadUrl: [] };
  return {
    calls: calls,
    async listFolderChildren() { return []; },
    async *getDeltaPages() {
      for (const page of opts.pages) yield page;
    },
    async getDownloadUrl(itemId) {
      calls.getDownloadUrl.push(itemId);
      return 'https://download.example/' + itemId;
    },
    async downloadById(itemId, destPath, expectedSize, syncRootArg, onProgress) {
      calls.downloadById.push(itemId);
      if (typeof onProgress === 'function') {
        onProgress({ bytesDownloaded: expectedSize || 0, totalBytes: expectedSize });
      }
      await writeSized(destPath, expectedSize, 'dl:' + itemId);
      return destPath;
    },
    async downloadToStream(url, destPath, expectedSize) {
      calls.downloadToStream.push(url);
      await writeSized(destPath, expectedSize, String(url));
      return destPath;
    },
  };
}

const REAL_PAGES = [{
  value: [
    { id: 'd1', name: 'Mes documents', folder: { childCount: 2 }, parentReference: { path: '/drive/root:/' } },
    { id: 'f1', name: 'rapport.pdf', size: 11, file: { mimeType: 'application/pdf', hashes: { sha1Hash: 'h1' } }, parentReference: { path: '/drive/root:/Mes documents' }, lastModifiedDateTime: '2026-01-01T00:00:00Z' },
    { id: 'f2', name: 'notes.txt', size: 5, file: { mimeType: 'text/plain' }, parentReference: { path: '/drive/root:/Mes documents' }, lastModifiedDateTime: '2026-01-01T00:00:00Z' },
    { id: 'f3', name: 'photo.jpg', size: 7, file: { mimeType: 'image/jpeg' }, parentReference: { path: '/drive/root:/' }, lastModifiedDateTime: '2026-01-01T00:00:00Z' },
  ],
  deltaLink: 'tok-real-1',
}];

test('delta REEL (aucun downloadUrl): les fichiers sont telecharges via leur id', async () => {
  const graph = makeRealGraph({ pages: REAL_PAGES });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.downloaded, 3, 'les 3 fichiers doivent etre telecharges');
  assert.equal(stats.errors, 0);
  assert.ok(fs.existsSync(path.join(syncRoot, 'Mes documents', 'rapport.pdf')));
  assert.ok(fs.existsSync(path.join(syncRoot, 'Mes documents', 'notes.txt')));
  assert.ok(fs.existsSync(path.join(syncRoot, 'photo.jpg')));
  // Resolution par id : soit downloadById, soit getDownloadUrl + downloadToStream.
  const resolvedById = graph.calls.downloadById.length >= 3 ||
    (graph.calls.getDownloadUrl.length >= 3 && graph.calls.downloadToStream.length >= 3);
  assert.ok(resolvedById, 'downloadUrl resolu par id (downloadById='.length +
    graph.calls.downloadById.length + ', getDownloadUrl=' + graph.calls.getDownloadUrl.length + ')');
  assert.equal(stateStore.loadState().deltaLink, 'tok-real-1');
});

test('aucun client capable de resoudre les URLs: erreur explicite, pas de silence', async () => {
  const graph = {
    async listFolderChildren() { return []; },
    async *getDeltaPages() { yield REAL_PAGES[0]; },
    async downloadToStream(url, destPath, expectedSize) { await writeSized(destPath, expectedSize, url); },
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const events = [];
  const stats = await engine.runOnce(
    { sourcePath: '/', targetSubdir: '', includeDeleted: false },
    { onProgress: (e) => events.push(e) }
  );
  assert.equal(stats.downloaded, 0);
  assert.ok(stats.errors >= 3, 'chaque fichier non resolu doit compter en erreur (vu: ' + stats.errors + ')');
  assert.ok(events.some((e) => e.phase === 'error'), 'evenement error emis pour chaque fichier');
  const st = stateStore.loadState();
  assert.notEqual(st.deltaLink, 'tok-real-1', 'le deltaLink ne doit PAS avancer quand des fichiers ont ete ignores');
});

test('downloadById en echec pour un fichier: erreur comptee, autres fichiers OK, jeton non avance', async () => {
  const graph = makeRealGraph({ pages: REAL_PAGES });
  const base = graph.downloadById.bind(graph);
  graph.downloadById = async (itemId, destPath, expectedSize, syncRootArg, onProgress) => {
    if (itemId === 'f2') throw new Error('Graph HTTP 404 : introuvable');
    return base(itemId, destPath, expectedSize, syncRootArg, onProgress);
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.downloaded, 2);
  assert.equal(stats.errors, 1);
  assert.ok(fs.existsSync(path.join(syncRoot, 'Mes documents', 'rapport.pdf')));
  assert.ok(!fs.existsSync(path.join(syncRoot, 'Mes documents', 'notes.txt')));
  assert.notEqual(stateStore.loadState().deltaLink, 'tok-real-1',
    'jeton non avance tant qu\'une erreur subsiste (le prochain run retentera)');
});

test('raccourcis delta (remoteItem, sans facet file): ignores silencieusement, les vrais fichiers sont telecharges', async () => {
  const pages = [{
    value: [
      { id: 's1', name: 'raccourci.lnk', remoteItem: { id: 'r1' }, parentReference: { path: '/drive/root:/' } },
      { id: 'f9', name: 'vrai.txt', size: 4, file: { mimeType: 'text/plain' }, parentReference: { path: '/drive/root:/' } },
    ],
    deltaLink: 'tok-shortcut',
  }];
  const graph = makeRealGraph({ pages: pages });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.errors, 0, 'un raccourci n\'est pas une erreur');
  assert.equal(stats.downloaded, 1);
  assert.ok(fs.existsSync(path.join(syncRoot, 'vrai.txt')));
  assert.equal(stateStore.loadState().deltaLink, 'tok-shortcut');
});

test('compat: item AVEC downloadUrl inline reste telecharge via downloadToStream', async () => {
  const pages = [{
    value: [
      { id: 'f-old', name: 'legacy.txt', size: 6, file: { mimeType: 'text/plain' }, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'https://legacy.example/f-old' },
    ],
    deltaLink: 'tok-legacy',
  }];
  const graph = {
    async listFolderChildren() { return []; },
    async *getDeltaPages() { yield pages[0]; },
    async downloadToStream(url, destPath, expectedSize) {
      await writeSized(destPath, expectedSize, String(url));
      return destPath;
    },
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.downloaded, 1);
  assert.equal(stats.errors, 0);
  assert.ok(fs.existsSync(path.join(syncRoot, 'legacy.txt')));
  assert.equal(stateStore.loadState().deltaLink, 'tok-legacy');
});

test('etat legacy (bugge) invalide: un deltaLink deja persiste par l\'ancien moteur est ignore', async () => {
  // Ancien format de stateKey (avant versionnage) : '/||0' =
  // [sourcePath='/', targetSubdir='', includeDeleted=false].join('|').
  stateStore.updateState({ deltaLink: 'tok-buggy', stateKey: '/||0' });
  let seenLink = 'unset';
  const graph = makeRealGraph({ pages: REAL_PAGES });
  const orig = graph.getDeltaPages.bind(graph);
  graph.getDeltaPages = async function* (folderPath, initialLink) {
    seenLink = initialLink;
    yield* orig(folderPath, initialLink);
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(seenLink, null, 'le run demarre en scan complet (ancien jeton ignore)');
  assert.equal(stats.downloaded, 3);
});
