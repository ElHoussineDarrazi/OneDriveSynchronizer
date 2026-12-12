const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const authRouter = require('./auth');
const { createSyncRouter } = require('./syncRoutes');
const { createEngine } = require('./syncEngine');
const { createGraphClient } = require('./graphClient');

/**
 * Point d'entree du backend OneDriveSynchronizer.
 *
 * - createApp(deps) : fabrique l'application Express (memoire de test : on
 *   peut injecter un faux graphClient/engine, aucun listen implicite).
 * - start()       : demarre le serveur HTTP (utilise par `node src/index.js`).
 *
 * Tests : definir ODS_FAKE_GRAPH=1 pour utiliser un faux client Microsoft
 * Graph entierement en memoire (aucun appel reseau vers Microsoft).
 */

function createFakeGraphClient() {
  // Faux Graph minimal et deterministe pour les tests d'integration HTTP.
  // Racine : dossier "Documents" + fichier "fake.txt" (2 telechargements).
  return {
    async listFolderChildren(folderPath) {
      if (!folderPath || folderPath === '/') {
        return [
          { id: 'd1', name: 'Documents', folder: true, size: null, path: '/Documents' },
          { id: 'f1', name: 'fake.txt', folder: false, size: 13, path: '/fake.txt' },
        ];
      }
      if (folderPath === '/Documents') {
        return [{ id: 'f2', name: 'note.txt', folder: false, size: 9, path: '/Documents/note.txt' }];
      }
      return [];
    },
    async *getDeltaPages(folderPath, initialLink) {
      void initialLink;
      void folderPath;
      yield {
        value: [
          { id: 'f1', name: 'fake.txt', size: 13, file: {}, parentReference: { path: '/drive/root:/' }, '@microsoft.graph.downloadUrl': 'fake://fake.txt' },
          { id: 'd1', name: 'Documents', folder: { childCount: 1 }, parentReference: { path: '/drive/root:/' } },
          { id: 'f2', name: 'note.txt', size: 9, file: {}, parentReference: { path: '/drive/root:/Documents' }, '@microsoft.graph.downloadUrl': 'fake://note.txt' },
        ],
        deltaLink: 'fake-delta-link',
        nextLink: null,
      };
    },
    async downloadToStream(url, destPath) {
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
      const data = 'content-of:' + String(url).replace('fake://', '');
      await fs.promises.writeFile(destPath, data);
      return destPath;
    },
  };
}

function buildGraphClient(deps) {
  deps = deps || {};
  if (deps.graphClient) return deps.graphClient;
  if (process.env.ODS_FAKE_GRAPH === '1') return createFakeGraphClient();
  return createGraphClient({ getAccessToken: authRouter.getValidAccessToken });
}

function createApp(deps) {
  deps = deps || {};
  var app = express();
  var PORT = process.env.PORT || 3000;

  app.use(cors());
  app.use(express.json());

  // Route de base : info sur le backend
  app.get('/api/health', function (req, res) {
    res.json({ status: 'ok', service: 'OneDriveSynchronizer-backend' });
  });

  // Authentification Microsoft + acces OneDrive (Microsoft Graph)
  app.use('/api/auth', authRouter);
  app.use('/api', authRouter);

  // Synchronisation OneDrive -> NAS
  var graphClient = buildGraphClient(deps);
  var engine = deps.engine || createEngine({ graphClient: graphClient });
  // En mode fake (tests), on ne bloque pas sur isConfigured() : le faux client
  // ne contacte jamais Microsoft. En production, le garde-fou reste actif.
  var syncIsConfigured = deps.isConfigured || (isFakeGraphEnabled()
    ? function () { return true; }
    : authRouter.isConfigured);
  app.use('/api/sync', createSyncRouter({
    engine: engine,
    isConfigured: syncIsConfigured,
  }));

  app._engine = engine;
  app._graphClient = graphClient;

  return app;
}

function start() {
  var app = createApp();
  var PORT = process.env.PORT || 3000;
  var server = app.listen(PORT, function () {
    console.log('Backend Express demarre sur http://localhost:' + PORT);
    console.log('[auth] Microsoft configure : ' + (authRouter.isConfigured() ? 'OUI' : 'NON (definir MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET / REDIRECT_URI)'));
  });
  return server;
}

function isFakeGraphEnabled() {
  return process.env.ODS_FAKE_GRAPH === '1';
}

// `node src/index.js` demarre le serveur ; les tests requetent le module
// sans effet de bord (createApp + listen explicite dans le test).
if (require.main === module) {
  start();
}

module.exports = createApp;
module.exports.createApp = createApp;
module.exports.start = start;
module.exports.createFakeGraphClient = createFakeGraphClient;
