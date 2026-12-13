const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Tests du flux de progression temps reel (UX avancee) :
 * - snapshot de run expose par le moteur (getRunSnapshot) avec compteurs,
 *   totaux connus des le listing delta, fichier courant, octets et vitesse
 * - evenements enrichis : start/listing/download(progress octets)/skip/delete/error/done/aborted
 * - historique des runs persiste (historyStore)
 * - annulation propre d'un run en cours (AbortSignal)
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
let historyStore;

function rel(p) { return path.relative(syncRoot, p); }

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-ux-'));
  syncRoot = path.join(tmpDir, 'sync');
  fs.mkdirSync(syncRoot, { recursive: true });
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.SYNC_DIR = syncRoot;
  engineMod = freshRequire('../src/syncEngine');
  historyStore = freshRequire('../src/historyStore');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SYNC_DIR;
});

function makeFakeGraph(opts) {
  const calls = { deltaLinks: [], downloads: [] };
  return {
    calls: calls,
    async listFolderChildren() { return []; },
    async *getDeltaPages(folderPath, initialLink) {
      calls.deltaLinks.push(initialLink || null);
      for (const page of opts.pages) yield page;
    },
    async downloadToStream(url, destPath, expectedSize, syncRootArg, onProgress) {
      calls.downloads.push(url);
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
      const total = expectedSize != null ? expectedSize : 0;
      if (typeof onProgress === 'function' && total > 0) {
        // Simule des chunks : moitie puis total.
        onProgress({ bytesDownloaded: Math.floor(total / 2), totalBytes: total });
        onProgress({ bytesDownloaded: total, totalBytes: total });
      }
      let data = 'content-of:' + url;
      if (expectedSize != null) {
        if (data.length < expectedSize) data += '.'.repeat(expectedSize - data.length);
        else data = data.slice(0, expectedSize);
      }
      await fs.promises.writeFile(destPath, data);
    },
  };
}

test('snapshot: aucun run -> running=false, compteurs a zero', () => {
  const engine = engineMod.createEngine({ graphClient: makeFakeGraph({ pages: [] }), syncDir: syncRoot });
  const snap = engine.getRunSnapshot();
  assert.equal(snap.running, false);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.stats.total, 0);
  assert.equal(snap.currentFile, null);
});

test('snapshot pendant le run: total connu, compteurs, fichier courant, octets', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const graph = makeFakeGraph({
    pages: [{
      value: [
        { id: '1', name: 'a.txt', size: 100, file: {}, parentReference: { path: '/drive/root:/Docs' }, '@microsoft.graph.downloadUrl': 'ua' },
        { id: '2', name: 'b.txt', size: 50, file: {}, parentReference: { path: '/drive/root:/Docs' }, '@microsoft.graph.downloadUrl': 'ub' },
      ],
      deltaLink: 'lg',
    }],
  });
  const origDownload = graph.downloadToStream.bind(graph);
  graph.downloadToStream = async function (url, dest, size, root, onProgress) {
    if (url === 'ub') await gate;
    return origDownload(url, dest, size, root, onProgress);
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const runPromise = engine.runOnce({ sourcePath: '/Docs', targetSubdir: '', includeDeleted: false });
  // Laisse le moteur traiter le 1er fichier puis bloquer sur le 2e.
  await new Promise((r) => setTimeout(r, 50));
  const snap = engine.getRunSnapshot();
  assert.equal(snap.running, true);
  assert.equal(snap.stats.total, 2);
  assert.equal(snap.stats.downloaded, 1);
  assert.equal(snap.currentFile && snap.currentFile.name, 'b.txt');
  assert.equal(snap.totalBytes, 150);
  release();
  const stats = await runPromise;
  assert.equal(stats.downloaded, 2);
});

test('evenements enrichis: start, download avec octets, done avec duree', async () => {
  const events = [];
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: '1', name: 'x.bin', size: 40, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'ux' }], deltaLink: 'lx' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const stats = await engine.runOnce(
    { sourcePath: '/', targetSubdir: '', includeDeleted: false },
    { onProgress: (e) => events.push(e) }
  );
  const phases = events.map((e) => e.phase);
  assert.ok(phases.includes('start'), 'event start emis');
  assert.ok(phases.includes('listing'), 'event listing emis');
  const dl = events.find((e) => e.phase === 'download');
  assert.ok(dl, 'event download emis');
  assert.equal(dl.size, 40);
  const prog = events.filter((e) => e.phase === 'progress');
  assert.ok(prog.length >= 1, 'au moins un event progress (octets)');
  assert.equal(prog[prog.length - 1].bytesDownloaded, 40);
  const done = events.find((e) => e.phase === 'done');
  assert.ok(done, 'event done emis');
  assert.equal(typeof done.durationMs, 'number');
  assert.equal(stats.totalBytes, 40);
});

test('historique: les runs termines sont persistes et relus', async () => {
  const graph = makeFakeGraph({
    pages: [{ value: [{ id: '1', name: 'h.txt', size: 3, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'uh' }], deltaLink: 'lh' }],
  });
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  await engine.runOnce({ sourcePath: '/', targetSubdir: '', includeDeleted: false });
  const hist = historyStore.loadHistory();
  assert.ok(Array.isArray(hist) && hist.length >= 1, 'historique non vide');
  const last = hist[hist.length - 1];
  assert.equal(last.stats.downloaded, 1);
  assert.ok(last.finishedAt, 'finishedAt renseigne');
  assert.equal(last.sourcePath, '/');
});

test('historique: plafond de taille (les plus anciens sortent)', () => {
  for (let i = 0; i < 40; i++) {
    historyStore.appendRun({ runId: 'run-' + i, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), sourcePath: '/', stats: { downloaded: 0, skipped: 0, deleted: 0, errors: 0, total: 0 }, errors: [] });
  }
  const hist = historyStore.loadHistory();
  assert.ok(hist.length <= 20, 'plafond 20 runs, obtenu ' + hist.length);
  assert.equal(hist[hist.length - 1].runId, 'run-39');
});

test('annulation: AbortSignal stoppe le run proprement (phase aborted)', async () => {
  const controller = new AbortController();
  let release;
  const gate = new Promise((r) => { release = r; });
  const graph = makeFakeGraph({
    pages: [{
      value: [
        { id: '1', name: 'a.txt', size: 10, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'ua' },
        { id: '2', name: 'b.txt', size: 10, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'ub' },
      ],
      deltaLink: 'la',
    }],
  });
  const origDownload = graph.downloadToStream.bind(graph);
  graph.downloadToStream = async function (url, dest, size, root, onProgress) {
    if (url === 'ub') {
      await gate;
      const err = new Error('aborted');
      err.code = 'aborted';
      throw err;
    }
    return origDownload(url, dest, size, root, onProgress);
  };
  const engine = engineMod.createEngine({ graphClient: graph, syncDir: syncRoot });
  const events = [];
  const runPromise = engine.runOnce(
    { sourcePath: '/', targetSubdir: '', includeDeleted: false },
    { onProgress: (e) => events.push(e), signal: controller.signal }
  );
  await new Promise((r) => setTimeout(r, 50));
  controller.abort();
  release();
  const stats = await runPromise;
  assert.equal(stats.aborted, true);
  assert.ok(events.some((e) => e.phase === 'aborted'), 'event aborted emis');
  const snap = engine.getRunSnapshot();
  assert.equal(snap.running, false);
  assert.equal(snap.phase, 'aborted');
});
