const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

/**
 * Tests d'integration HTTP des routes de synchronisation.
 * On monte l'app Express (src/index.js) avec un faux client Graph injecte
 * via la variable d'environnement ODS_FAKE_GRAPH=1 (voir src/index.js) :
 * ainsi AUCUN appel reseau Microsoft n'est effectue pendant les tests.
 */

function freshRequire(rel) {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('backend' + path.sep + 'src')) delete require.cache[k];
  }
  return require(rel);
}

let tmpDir;
let server;
let baseUrl;

async function startServer(extraEnv) {
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.SYNC_DIR = path.join(tmpDir, 'sync');
  process.env.ODS_FAKE_GRAPH = '1';
  Object.assign(process.env, extraEnv || {});
  const appFactory = freshRequire('../src/index');
  const app = typeof appFactory === 'function' ? appFactory() : appFactory;
  return new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    server = null;
  });
}

async function req(method, urlPath, body) {
  const res = await fetch(baseUrl + urlPath, {
    method: method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  return { status: res.status, body: json, text: text };
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-http-'));
  await startServer();
});

afterEach(async () => {
  await closeServer();
  delete process.env.ODS_FAKE_GRAPH;
  delete process.env.MICROSOFT_CLIENT_ID;
  delete process.env.MICROSOFT_CLIENT_SECRET;
  delete process.env.REDIRECT_URI;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SYNC_DIR;
});

test('GET /api/health repond ok', async () => {
  const r = await req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
});

test('GET /api/sync/config sans config => 200 avec config nulle', async () => {
  const r = await req('GET', '/api/sync/config');
  assert.equal(r.status, 200);
  assert.equal(r.body.config, null);
});

test('POST /api/sync/config persiste puis GET la restitue', async () => {
  const post = await req('POST', '/api/sync/config', {
    sourcePath: '/Documents', targetSubdir: 'archive', includeDeleted: true,
  });
  assert.equal(post.status, 200);
  assert.equal(post.body.config.sourcePath, '/Documents');
  assert.equal(post.body.config.targetSubdir, 'archive');
  const get = await req('GET', '/api/sync/config');
  assert.equal(get.body.config.sourcePath, '/Documents');
});

test('POST /api/sync/config avec sourcePath invalide => 400', async () => {
  const r = await req('POST', '/api/sync/config', { sourcePath: 42 });
  assert.equal(r.status, 400);
});

test('GET /api/drive/browse liste la racine (fake graph)', async () => {
  const r = await req('GET', '/api/drive/browse?path=' + encodeURIComponent('/'));
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.items));
  assert.ok(r.body.items.some((i) => i.name === 'Documents' && i.folder === true));
});

test('GET /api/drive/browse avec traversal => 400', async () => {
  const r = await req('GET', '/api/drive/browse?path=' + encodeURIComponent('/../etc'));
  assert.equal(r.status, 400);
});

test('POST /api/sync/run (fake graph) telecharge et renvoie les stats', async () => {
  await req('POST', '/api/sync/config', { sourcePath: '/', targetSubdir: '', includeDeleted: false });
  const r = await req('POST', '/api/sync/run', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.stats.downloaded, 2);
  const target = path.join(process.env.SYNC_DIR, 'fake.txt');
  assert.ok(fs.existsSync(target), 'le fichier fake doit exister sous SYNC_DIR');
});

test('GET /api/sync/status expose running/lastRun/stats', async () => {
  await req('POST', '/api/sync/run', {});
  const r = await req('GET', '/api/sync/status');
  assert.equal(r.status, 200);
  assert.equal(r.body.running, false);
  assert.ok(r.body.lastRunAt, 'lastRunAt doit etre renseigne apres un run');
});
