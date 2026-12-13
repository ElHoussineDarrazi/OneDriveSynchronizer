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
 * - downloadById(itemId, destPath, ...) / getDownloadUrl(itemId) : resolvent
 *   l'URL de telechargement d'un item delta (le delta Graph ne fournit PAS
 *   `@microsoft.graph.downloadUrl`) via
 *   `GET /me/drive/items/{id}/content` (redirection 302 pre-authentifiee).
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

  /**
   * Resout l'URL pre-authentifiee d'un item via
   * `GET /me/drive/items/{id}/content` : Graph repond 302 (Location = URL
   * de telechargement temporaire, sans Authorization). `redirect: 'manual'`
   * est indispensable pour capter Location sans suivre la redirection avec
   * le header Authorization. En repli (certains environnements suivent la
   * redirection malgre `manual`), une reponse 200 directe est acceptee : on
   * renvoie alors l'URL /content elle-meme (downloadById, lui, gere ce cas
   * en consommant directement le corps de la reponse).
   */
  async function getDownloadUrl(itemId) {
    var token = await getAccessToken();
    if (!token) {
      var e = new Error('not_authenticated');
      e.code = 'not_authenticated';
      throw e;
    }
    var pathOnly = '/me/drive/items/' + encodeURIComponent(String(itemId)) + '/content';
    var url = baseUrl + pathOnly;
    var res = await fetchImpl(url, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'manual',
    });
    if (res.status === 302 || res.status === 301 || res.status === 307 || res.status === 308) {
      var location = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('location')
        : null;
      if (location) return location;
      throw new Error('Graph ' + pathOnly + ' HTTP ' + res.status + ' : redirection sans Location');
    }
    if (!res.ok) {
      var text = '';
      try { text = await res.text(); } catch (e2) { /* ignore */ }
      var json = {};
      try { json = JSON.parse(text); } catch (e3) { /* ignore */ }
      var detail = (json.error && json.error.message) || text.slice(0, 300);
      var err = new Error('Graph ' + pathOnly + ' HTTP ' + res.status + ' : ' + detail);
      err.status = res.status;
      throw err;
    }
    // Reponse 200 directe (redirection deja suivie) : renvoyer l'URL /content.
    return url;
  }

  /**
   * Telecharge un item delta par son id : resout l'URL pre-authentifiee via
   * GET /me/drive/items/{id}/content (302 manuel), puis telecharge le corps
   * SANS en-tete Authorization (URL signee). Meme contrat que
   * downloadToStream (.part + rename atomique + controle de taille).
   * Signature : downloadById(id, dest, expectedSize, syncRoot, onProgress).
   */
  async function downloadById(itemId, destPath, expectedSize, syncRoot, onProgress) {
    if (typeof syncRoot === 'function') { onProgress = syncRoot; syncRoot = null; }
    if (syncRoot) assertInsideDir(syncRoot, destPath);
    var token = await getAccessToken();
    if (!token) {
      var e = new Error('not_authenticated');
      e.code = 'not_authenticated';
      throw e;
    }
    var pathOnly = '/me/drive/items/' + encodeURIComponent(String(itemId)) + '/content';
    var res = await fetchImpl(baseUrl + pathOnly, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'manual',
    });
    var downloadUrl = null;
    if (res.status === 302 || res.status === 301 || res.status === 307 || res.status === 308) {
      downloadUrl = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('location')
        : null;
      if (!downloadUrl) {
        throw new Error('Graph ' + pathOnly + ' HTTP ' + res.status + ' : redirection sans Location');
      }
    } else if (!res.ok) {
      var text = '';
      try { text = await res.text(); } catch (e2) { /* ignore */ }
      var json = {};
      try { json = JSON.parse(text); } catch (e3) { /* ignore */ }
      var detail = (json.error && json.error.message) || text.slice(0, 300);
      var err = new Error('Graph ' + pathOnly + ' HTTP ' + res.status + ' : ' + detail);
      err.status = res.status;
      throw err;
    }
    // Reponse 200 : le fetch a suivi la redirection, le corps est deja la.
    if (!downloadUrl) {
      return streamBodyToFile(res, destPath, expectedSize, syncRoot, onProgress);
    }
    // URL signee : NE PAS renvoyer Authorization (elle rejetterait la requete).
    var fileRes = await fetchImpl(downloadUrl, { redirect: 'follow' });
    if (!fileRes.ok) {
      throw new Error('Telechargement HTTP ' + fileRes.status + ' pour ' + downloadUrl);
    }
    if (!fileRes.body) {
      throw new Error('Reponse sans corps pour ' + downloadUrl);
    }
    return streamBodyToFile(fileRes, destPath, expectedSize, syncRoot, onProgress);
  }

  /** Ecrit le corps d'une reponse fetch vers `destPath + ".part"` puis renomme. */
  async function streamBodyToFile(res, destPath, expectedSize, syncRootArg, onProgress) {
    if (typeof syncRootArg === 'function') { onProgress = syncRootArg; syncRootArg = null; }
    if (syncRootArg) assertInsideDir(syncRootArg, destPath);
    var dir = path.dirname(destPath);
    await fs.promises.mkdir(dir, { recursive: true });
    var tmpPath = destPath + '.part';
    var source;
    if (typeof Readable.fromWeb === 'function' && res.body) {
      source = Readable.fromWeb(res.body);
    } else {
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
    downloadById: downloadById,
    getDownloadUrl: getDownloadUrl,
    childrenEndpoint: childrenEndpoint,
    deltaEndpoint: deltaEndpoint,
  };
}

module.exports = { createGraphClient: createGraphClient };
