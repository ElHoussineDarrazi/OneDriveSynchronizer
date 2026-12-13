const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream').promises || require('stream').promises;
const { assertInsideDir } = require('./safePath');

/**
 * Client Microsoft Graph minimal pour la synchronisation OneDrive -> local.
 *
 * - getDeltaPages(folderPath, initialLink) : genere les pages du delta Graph
 *   (GET /me/drive/root{path}:/delta, puis suit @odata.nextLink / deltaLink).
 *   Si `initialLink` est fourni, la reprise se fait dessus ; sinon scan complet.
 * - downloadToStream(downloadUrl, destPath) : telecharge un fichier vers
 *   `destPath + ".part"` puis renomme atomiquement. Verifie la taille si connue.
 * - listFolderChildren(folderPath) : enfants directs d'un dossier (navigateur UI).
 *
 * Le `getAccessToken` est injecte (voir auth.js) pour garder ce module testable
 * sans dependance a Entra ID : en production on passe `auth.getValidAccessToken`.
 */

var GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

function encodePathForGraph(p) {
  // Graph accepte /me/drive/root:/<chemin>:/children ; on encode chaque segment.
  return String(p)
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function childrenEndpoint(folderPath) {
  var p = (folderPath || '/').replace(/\\/g, '/');
  if (!p || p === '/') return '/me/drive/root/children';
  return '/me/drive/root:/' + encodePathForGraph(p) + ':/children';
}

function deltaEndpoint(folderPath) {
  var p = (folderPath || '/').replace(/\\/g, '/');
  if (!p || p === '/') return '/me/drive/root/delta';
  return '/me/drive/root:/' + encodePathForGraph(p) + ':/delta';
}

function createGraphClient(deps) {
  deps = deps || {};
  var getAccessToken = deps.getAccessToken;
  if (typeof getAccessToken !== 'function') {
    throw new Error('createGraphClient: getAccessToken requis');
  }
  var fetchImpl = deps.fetchImpl || fetch;
  var baseUrl = deps.baseUrl || GRAPH_BASE;

  async function graphFetch(urlOrPath, accessToken) {
    var url = urlOrPath.startsWith('http') ? urlOrPath : baseUrl + urlOrPath;
    var res = await fetchImpl(url, {
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    var text = await res.text();
    var json = {};
    try { json = JSON.parse(text); } catch (e) { /* ignore */ }
    if (!res.ok) {
      var detail = (json.error && json.error.message) || text.slice(0, 300);
      var err = new Error('Graph ' + urlOrPath + ' HTTP ' + res.status + ' : ' + detail);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async function graphGet(pathname) {
    var token = await getAccessToken();
    if (!token) {
      var e = new Error('not_authenticated');
      e.code = 'not_authenticated';
      throw e;
    }
    return graphFetch(pathname, token);
  }

  // Normalise les items renvoyes par Graph pour le navigateur UI.
  function normalizeChild(item, folderPath) {
    return {
      id: item.id,
      name: item.name,
      folder: Boolean(item.folder),
      size: item.size != null ? item.size : null,
      lastModifiedDateTime: item.lastModifiedDateTime || null,
      path: (folderPath === '/' ? '' : folderPath) + '/' + item.name,
    };
  }

  async function listFolderChildren(folderPath) {
    var data = await graphGet(childrenEndpoint(folderPath || '/'));
    return (data.value || []).map(function (item) {
      return normalizeChild(item, folderPath || '/');
    });
  }

  /**
   * Genere les pages delta. Chaque page : { value: [...], deltaLink }.
   * La derniere page porte `deltaLink` ; les suivantes portent `nextLink`.
   */
  async function* getDeltaPages(folderPath, initialLink) {
    var token = await getAccessToken();
    if (!token) {
      var e = new Error('not_authenticated');
      e.code = 'not_authenticated';
      throw e;
    }
    var url = initialLink && String(initialLink).startsWith('http')
      ? String(initialLink)
      : baseUrl + deltaEndpoint(folderPath || '/');
    while (url) {
      var page = await graphFetch(url, token);
      var deltaLink = page['@microsoft.graph.deltaLink'] || null;
      var nextLink = page['@odata.nextLink'] || null;
      yield { value: page.value || [], deltaLink: deltaLink, nextLink: nextLink };
      if (deltaLink) break;
      url = nextLink;
    }
  }

  /**
   * Telecharge `downloadUrl` vers `destPath` via un fichier temporaire
   * "<dest>.part" puis rename (atomique sur le meme FS). Controle la taille
   * quand `expectedSize` est fourni.
   *
   * `onProgress` (optionnel) recoit des evenements de progression par octets :
   *   { bytesDownloaded, totalBytes } — appeles au fur et a mesure du stream
   *   (au plus ~1 fois par chunk considere). Le 5e argument historique
   *   `syncRoot` reste accepte pour compatibilite.
   */
  async function downloadToStream(downloadUrl, destPath, expectedSize, syncRoot, onProgress) {
    if (typeof syncRoot === 'function') { onProgress = syncRoot; syncRoot = null; }
    if (syncRoot) assertInsideDir(syncRoot, destPath);
    var dir = path.dirname(destPath);
    await fs.promises.mkdir(dir, { recursive: true });
    var tmpPath = destPath + '.part';
    var res = await fetchImpl(downloadUrl, { redirect: 'follow' });
    if (!res.ok) {
      throw new Error('Telechargement HTTP ' + res.status + ' pour ' + downloadUrl);
    }
    if (!res.body) {
      throw new Error('Reponse sans corps pour ' + downloadUrl);
    }
    var source;
    if (typeof Readable.fromWeb === 'function') {
      source = Readable.fromWeb(res.body);
    } else {
      // Fallback : buffer complet (petits fichiers / environnements exotiques).
      var buf = Buffer.from(await res.arrayBuffer());
      source = Readable.from([buf]);
    }
    var totalBytes = expectedSize != null ? expectedSize : null;
    var bytesDownloaded = 0;
    var counter = new (require('stream').Transform)({
      transform: function (chunk, enc, cb) {
        bytesDownloaded += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress({ bytesDownloaded: bytesDownloaded, totalBytes: totalBytes }); } catch (e) { /* ignore */ }
        }
        cb(null, chunk);
      },
    });
    var dest = fs.createWriteStream(tmpPath);
    await pipeline(source, counter, dest);
    if (expectedSize != null) {
      var st = await fs.promises.stat(tmpPath);
      if (st.size !== expectedSize) {
        try { await fs.promises.unlink(tmpPath); } catch (e) { /* ignore */ }
        throw new Error(
          'Taille incomplete pour ' + path.basename(destPath) +
          ' : ' + st.size + ' / ' + expectedSize + ' octets'
        );
      }
    }
    await fs.promises.rename(tmpPath, destPath);
    return destPath;
  }

  return {
    graphGet: graphGet,
    listFolderChildren: listFolderChildren,
    getDeltaPages: getDeltaPages,
    downloadToStream: downloadToStream,
    childrenEndpoint: childrenEndpoint,
    deltaEndpoint: deltaEndpoint,
  };
}

module.exports = { createGraphClient: createGraphClient };
