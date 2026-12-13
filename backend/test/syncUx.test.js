const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Tests d'integration HTTP du flux temps reel (UX avancee) :
 * - GET /api/sync/events (SSE) : snapshot initial + evenements pendant un run
 * - POST /api/sync/run demarre en arriere-plan (202) quand ?async=1 / {async:true},
 *   progression visible via SSE + snapshot ; POST /api/sync/cancel annule proprement
 * - GET /api/sync/history : runs passes
 * - GET /api/sync/status inclut le snapshot du run (run)
 * Reste en mode ODS_FAKE_GRAPH=1 : aucun appel reseau Microsoft.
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

async function startServer() {
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.SYNC_DIR = path.join(tmpDir, 'sync');
  process.env.ODS_FAKE_GRAPH = '1';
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-ux-http-'));
  await startServer();
});

afterEach(async () => {
  await closeServer();
  delete process.env.ODS_FAKE_GRAPH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SYNC_DIR;
});

async function readSseUntil(urlPath, predicate, timeoutMs) {
  const res = await fetch(baseUrl + urlPath, { headers: { Accept: 'text/event-stream' } });
  assert.ok(res.body, 'corps SSE attendu');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  const started = Date.now();
  try {
    while (Date.now() - started < timeoutMs) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 2);
        if (!raw) continue;
        let dataLine = raw.split('\n').find((l) => l.startsWith('data:')) || '';
        const jsonText = dataLine.slice(5).trim();
        if (!jsonText) continue;
        const evt = JSON.parse(jsonText);
        events.push(evt);
        if (predicate(evt)) {
          try { reader.cancel(); } catch (e) { /* ignore */ }
          return events;
        }
      }
    }
  } finally {
    try { reader.cancel(); } catch (e) { /* ignore */ }
  }
  return events;
}

test('GET /api/sync/events envoie un snapshot initial', async () => {
  const events = await readSseUntil('/api/sync/events', (e) => e.type === 'snapshot', 8000);
  assert.ok(events.length >= 1, 'au moins un evenement snapshot');
  assert.ok('running' in events[0].snapshot, 'snapshot contient running');
});

test('POST /api/sync/run?async=1 demarre en arriere-plan (202) et SSE diffuse la progression', async () => {
  const ssePromise = readSseUntil('/api/sync/events', (e) => e.type === 'event' && e.event && e.event.phase === 'done', 15000);
  const run = await req('POST', '/api/sync/run?async=1', { sourcePath: '/', targetSubdir: '', includeDeleted: false });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const events = await ssePromise;
  const phases = events.filter((e) => e.type === 'event').map((e) => e.event.phase);
  assert.ok(phases.includes('start'), 'phase start vue en SSE');
  assert.ok(phases.includes('done'), 'phase done vue en SSE');
  const status = await req('GET', '/api/sync/status');
  assert.equal(status.body.running, false);
  assert.ok(status.body.run, 'status inclut le snapshot du run');
  assert.equal(status.body.run.stats.downloaded, 2);
});

test('GET /api/sync/history liste les runs passes', async () => {
  await req('POST', '/api/sync/run', {});
  const h = await req('GET', '/api/sync/history');
  assert.equal(h.status, 200);
  assert.ok(Array.isArray(h.body.runs));
  assert.ok(h.body.runs.length >= 1, 'au moins un run dans historique');
});

test('POST /api/sync/cancel sans run en cours -> 200 cancelled=false', async () => {
  const r = await req('POST', '/api/sync/cancel', {});
  assert.equal(r.status, 200);
  assert.equal(r.body.cancelled, false);
});

test('POST /api/sync/run synchrone reste compatible (200 + stats)', async () => {
  const r = await req('POST', '/api/sync/run', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.stats.downloaded, 2);
});
