const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Tests unitaires du client Graph : resolution de l'URL de telechargement
 * par id d'item. Le delta Graph ne fournit pas
 * `@microsoft.graph.downloadUrl` ; il faut passer par
 * `GET /me/drive/items/{id}/content` qui repond 302 vers une URL
 * pre-authentifiee (a telecharger SANS en-tete Authorization).
 */

let tmpDir;
let graphMod;

function freshGraph() {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('backend' + path.sep + 'src')) delete require.cache[k];
  }
  return require('../src/graphClient');
}

function webBody(text) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return stream;
}

function headersOf(map) {
  return {
    get(name) {
      const key = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
    },
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ods-graph-'));
  graphMod = freshGraph();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('downloadById: capte la redirection 302 de /content puis telecharge sans Authorization', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts: opts || {} });
    if (String(url).includes('/me/drive/items/item-123/content')) {
      assert.equal(opts.redirect, 'manual', 'redirect manuel pour capter Location');
      assert.equal(opts.headers.Authorization, 'Bearer tok-abc');
      return {
        ok: false,
        status: 302,
        headers: headersOf({ location: 'https://cdn.example/file.bin?sig=xyz' }),
        body: null,
        text: async () => '',
      };
    }
    // Deuxieme appel : URL pre-authentifiee, aucun en-tete Authorization.
    assert.equal(String(url), 'https://cdn.example/file.bin?sig=xyz');
    assert.ok(!opts.headers || !opts.headers.Authorization, 'pas d\'en-tete Authorization vers le CDN');
    return { ok: true, status: 200, headers: headersOf({}), body: webBody('hello-world'), text: async () => '' };
  };
  const client = graphMod.createGraphClient({ getAccessToken: async () => 'tok-abc', fetchImpl: fetchImpl });
  const dest = path.join(tmpDir, 'out', 'hello.txt');
  const result = await client.downloadById('item-123', dest, 11);
  assert.equal(result, dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'hello-world');
  assert.equal(calls.length, 2);
});

test('downloadById: erreur HTTP explicite si /content refuse (404)', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 404,
    headers: headersOf({}),
    body: null,
    text: async () => '{"error":{"message":"item not found"}}',
  });
  const client = graphMod.createGraphClient({ getAccessToken: async () => 'tok', fetchImpl: fetchImpl });
  await assert.rejects(
    client.downloadById('missing', path.join(tmpDir, 'x.bin'), 3),
    /404/
  );
});

test('getDownloadUrl: renvoie la Location de la redirection 302', async () => {
  const fetchImpl = async (url, opts) => {
    assert.ok(String(url).includes('/me/drive/items/abc/content'));
    assert.equal(opts.headers.Authorization, 'Bearer tok');
    return {
      ok: false,
      status: 302,
      headers: headersOf({ location: 'https://cdn.example/a.bin' }),
      body: null,
      text: async () => '',
    };
  };
  const client = graphMod.createGraphClient({ getAccessToken: async () => 'tok', fetchImpl: fetchImpl });
  assert.equal(typeof client.getDownloadUrl, 'function');
  assert.equal(await client.getDownloadUrl('abc'), 'https://cdn.example/a.bin');
});

test('downloadById: not_authenticated si aucun jeton disponible', async () => {
  const client = graphMod.createGraphClient({
    getAccessToken: async () => null,
    fetchImpl: async () => { throw new Error('ne doit pas etre appele'); },
  });
  await assert.rejects(
    client.downloadById('x', path.join(tmpDir, 'x.bin'), 1),
    (err) => err.code === 'not_authenticated'
  );
});
