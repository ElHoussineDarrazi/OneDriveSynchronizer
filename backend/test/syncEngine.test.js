const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

/**
 * Tests du SyncEngine avec un faux client Graph en memoire.
 * Le fake expose la meme interface que graphClient :
 *   - listFolderChildren(path)  -> [{ id, name, folder, size, ... }]
 *   - getDeltaPages(folders?, initialLink?) -> async generator d'items Graph bruts
 *   - downloadToStream(url, destPath)       -> cree le fichier destPath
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
let configStore;
let stateStore;

function rel(p) { return path.relative(syncRoot, p); }

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-sync-'));
  syncRoot = path.join(tmpDir, 'sync');
  fs.mkdirSync(syncRoot, { recursive: true });
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.SYNC_DIR = syncRoot;
  engineMod = freshRequire('../src/syncEngine');
  configStore = freshRequire('../src/configStore');
  stateStore = freshRequire('../src/stateStore');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SYNC_DIR;
});

function makeFakeGraph(opts) {
  const calls = { delta: 0, deltaFolders: [], deltaLinks: [], downloads: [] };
  return {
    calls: calls,
    async listFolderChildren() { return []; },
    async *getDeltaPages(folderPath, initialLink) {
      calls.delta += 1;
      calls.deltaFolders.push(folderPath || null);
      calls.deltaLinks.push(initialLink || null);
      for (const page of opts.pages) {
        yield page;
      }
      if (opts.onDone) opts.onDone();
    },
    async downloadToStream(url, destPath, expectedSize) {
      calls.downloads.push(url);
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
      let data = 'content-of:' + url;
      if (expectedSize != null) {
        if (data.length < expectedSize) data += '.'.repeat(expectedSize - data.length);
        else data = data.slice(0, expectedSize);
      }
      await fs.promises.writeFile(destPath, data);
    },
  };
}

test('premier run: telecharge les fichiers et cree les dossiers', async () => {
  const graph = makeFakeGraph({
    pages: [{
      value: [
        { id: '1', name: 'doc.txt', folder: undefined, size: 5, file: {}, parentReference: { path: '/drive/root:/Documents' }, '@microsoft.graph.downloadUrl': 'u1' },
        { id: '2', name: 'Sous-dossier', folder: { childCount: 1 }, parentReference: { path: '/drive/root:/Documents' } },
        { id: '3', name: 'img.png', folder: undefined, size: 9, file: {}, parentReference: { path: '/drive/root:/Documents/Sous-dossier' }, '@microsoft.graph.downloadUrl': 'u3' },
      ],
      deltaLink: 'https://graph.example/delta/next?token=abc',
    }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/Documents', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.downloaded, 2);
  assert.deepEqual(
    fs.readdirSync(path.join(syncRoot, 'Documents')).sort(),
    ['Sous-dossier', 'doc.txt']
  );
  assert.ok(fs.existsSync(path.join(syncRoot, 'Documents', 'Sous-dossier', 'img.png')));
  assert.equal(stateStore.loadState().deltaLink, 'https://graph.example/delta/next?token=abc');
});

test('second run avec deltaLink: ne retelecharge pas les fichiers inchanges (skipped)', async () => {
  const pagesRun1 = [{
    value: [
      { id: '1', name: 'doc.txt', size: 5, file: {}, parentReference: { path: '/drive/root:/Documents' }, '@microsoft.graph.downloadUrl': 'u1' },
    ],
    deltaLink: 'link-1',
  }];
  const engine1 = engineMod.createEngine({ graphClient: makeFakeGraph({ pages: pagesRun1 }), syncDir: syncRoot });
  await engine1.runOnce({ sourcePath: '/Documents', targetSubdir: '', includeDeleted: false });
  const state1 = stateStore.loadState();
  assert.equal(state1.deltaLink, 'link-1');

  const graph2 = makeFakeGraph({
    pages: [{
      value: [
        { id: '1', name: 'doc.txt', size: 5, file: {}, parentReference: { path: '/drive/root:/Documents' }, '@microsoft.graph.downloadUrl': 'u1' },
      ],
      deltaLink: 'link-2',
    }],
  });
  const engine2 = engineMod.createEngine({ graphClient: graph2, syncDir: syncRoot });
  const stats = await engine2.runOnce({ sourcePath: '/Documents', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.skipped, 1);
  assert.equal(stats.downloaded, 0);
  assert.equal(graph2.calls.downloads.length, 0);
  assert.equal(graph2.calls.deltaLinks[0], 'link-1');
});

test('fichier modifie (taille differente): retelecharge', async () => {
  const engine1 = engineMod.createEngine({
    graphClient: makeFakeGraph({
      pages: [{ value: [{ id: '1', name: 'a.txt', size: 3, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'u1' }], deltaLink: 'l1' }],
    }),
    syncDir: syncRoot,
  });
  await engine1.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  const graph2 = makeFakeGraph({
    pages: [{ value: [{ id: '1', name: 'a.txt', size: 99, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'u1b' }], deltaLink: 'l2' }],
  });
  const engine2 = engineMod.createEngine({ graphClient: graph2, syncDir: syncRoot });
  const stats = await engine2.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.downloaded, 1);
  const content = fs.readFileSync(path.join(syncRoot, 'a.txt'), 'utf8');
  assert.ok(content.startsWith('content-of:u1b'), 'contenu retelecharge depuis la nouvelle URL');
});

test('deleted avec includeDeleted=false: ignore (aucune suppression locale)', async () => {
  const target = path.join(syncRoot, 'gone.txt');
  fs.writeFileSync(target, 'local-only');
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: '9', name: 'gone.txt', deleted: { state: 'deleted' }, parentReference: { path: '/drive/root:/' } }], deltaLink: 'lx' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(stats.deleted, 0);
  assert.ok(fs.existsSync(target));
});

test('deleted avec includeDeleted=true: supprime le fichier local', async () => {
  const target = path.join(syncRoot, 'gone.txt');
  fs.writeFileSync(target, 'local-only');
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: '9', name: 'gone.txt', deleted: { state: 'deleted' }, parentReference: { path: '/drive/root:/' } }], deltaLink: 'lx' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: true });
  assert.equal(stats.deleted, 1);
  assert.ok(!fs.existsSync(target));
});

test('targetSubdir: les fichiers atterrissent sous SYNC_DIR/<targetSubdir>/<chemin OneDrive complet>', async () => {
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: '1', name: 'x.txt', size: 1, file: {}, parentReference: { path: '/drive/root:/Docs' }, '@microsoft.graph.downloadUrl': 'ux' }], deltaLink: 'lt' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  await engine.runOnce({ sourcePath: '/Docs', targetSubdir: 'archive-2026', includeDeleted: false });
  assert.ok(fs.existsSync(path.join(syncRoot, 'archive-2026', 'Docs', 'x.txt')), 'fichier sous targetSubdir + chemin OneDrive complet (miroir)');
});

test('deltaLink invalide apres changement de sourcePath: redemarrage complet', async () => {
  configStore.saveConfig({ sourcePath: '/Docs', targetSubdir: '', includeDeleted: false });
  stateStore.updateState({ deltaLink: 'old-link', stateKey: 'stale-key' });
  const graph = makeFakeGraph({ pages: [{ value: [], deltaLink: 'new-link' }] });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  await engine.runOnce({ sourcePath: '/Photos', targetSubdir: '', includeDeleted: false });
  assert.equal(graph.calls.deltaLinks[0], null);
});

test('protection traversal: un nom distant "../../evil.txt" ne sort pas de SYNC_DIR', async () => {
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: 'e', name: '../../evil.txt', size: 4, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'ue' }], deltaLink: 'le' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  const outside = path.join(tmpDir, 'evil.txt');
  assert.ok(!fs.existsSync(outside), 'rien ne doit etre ecrit hors de SYNC_DIR');
  // Le fichier peut exister mais uniquement sous SYNC_DIR (sanitize).
  const walk = [];
  (function visit(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) visit(p); else walk.push(rel(p));
    }
  })(syncRoot);
  assert.ok(walk.every((p) => !p.startsWith('..')), 'tous les fichiers restent sous SYNC_DIR');
});

test('un run concurrent est rejete (deja en cours)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const graph = makeFakeGraph({ pages: [{ value: [], deltaLink: 'lg' }] });
  const orig = graph.getDeltaPages.bind(graph);
  graph.getDeltaPages = async function* (link) {
    await gate;
    yield* orig(link);
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const p1 = engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  await assert.rejects(
    engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false }),
    /deja en cours|already running/i
  );
  release();
  await p1;
});

test('progression notifiee via onProgress', async () => {
  const events = [];
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: '1', name: 'p.txt', size: 2, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'up' }], deltaLink: 'lp' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  await engine.runOnce(
    { sourcePath: '/', targetSubdir: '', includeDeleted: false },
    { onProgress: (e) => events.push(e) }
  );
  assert.ok(events.some((e) => e.phase === 'download'), 'au moins un evenement download');
  assert.ok(events.some((e) => e.phase === 'done'), 'evenement final done');
});
