const express = require('express');
const crypto = require('crypto');
const store = require('./tokenStore');

/**
 * Authentification Microsoft (OAuth 2.0 authorization code, tenant "consumers"
 * = comptes personnels Microsoft) pour acceder a OneDrive via Microsoft Graph.
 *
 * Variables d'environnement (voir backend/.env.example) :
 * - MICROSOFT_CLIENT_ID     : Application (client) ID enregistre dans Entra ID
 * - MICROSOFT_CLIENT_SECRET : secret client (certificat/secret enregistre)
 * - MICROSOFT_TENANT        : "consumers" par defaut (comptes personnels)
 * - REDIRECT_URI            : URL de retour enregistree dans Entra ID,
 *                             ex. http://192.168.1.118:3000/api/auth/callback
 * - FRONTEND_URL            : URL du frontend Angular (redirection apres login)
 *                             ex. http://192.168.1.118:8080
 */
const CLIENT_ID = process.env.MICROSOFT_CLIENT_ID || '';
const CLIENT_SECRET = process.env.MICROSOFT_CLIENT_SECRET || '';
const TENANT = process.env.MICROSOFT_TENANT || 'consumers';
const REDIRECT_URI = process.env.REDIRECT_URI || '';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:8080';
const SCOPES = (process.env.MICROSOFT_SCOPES ||
  'openid profile offline_access User.Read Files.ReadWrite.All').split(/\s+/).filter(Boolean);

const AUTHORITY = 'https://login.microsoftonline.com/' + TENANT;
const TOKEN_ENDPOINT = AUTHORITY + '/oauth2/v2.0/token';
const AUTH_ENDPOINT = AUTHORITY + '/oauth2/v2.0/authorize';
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

function isConfigured() {
  return Boolean(CLIENT_ID && CLIENT_SECRET && REDIRECT_URI);
}

function isFakeGraphEnabled() {
  return process.env.ODS_FAKE_GRAPH === '1';
}

function frontendRedirect(error, extra) {
  const params = new URLSearchParams();
  if (error) params.set('authError', error);
  if (extra) Object.entries(extra).forEach(function (entry) { params.set(entry[0], String(entry[1])); });
  const qs = params.toString();
  return FRONTEND_URL + (qs ? '?' + qs : '');
}

async function postForm(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  if (!res.ok) {
    const detail = json.error_description || json.error || text.slice(0, 300);
    throw new Error('Microsoft token endpoint HTTP ' + res.status + ' : ' + detail);
  }
  return json;
}

function buildAuthUrl(state) {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    response_mode: 'query',
    scope: SCOPES.join(' '),
    state: state,
  });
  return AUTH_ENDPOINT + '?' + params.toString();
}

async function exchangeCodeForTokens(code) {
  return postForm(TOKEN_ENDPOINT, {
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'authorization_code',
    code: code,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES.join(' '),
  });
}

async function refreshAccessToken(refreshToken) {
  return postForm(TOKEN_ENDPOINT, {
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: SCOPES.join(' '),
  });
}

function tokensFromResponse(tokenData, previous) {
  const prev = previous || {};
  return {
    accessToken: tokenData.access_token || prev.accessToken || null,
    refreshToken: tokenData.refresh_token || prev.refreshToken || null,
    idToken: tokenData.id_token || prev.idToken || null,
    scope: tokenData.scope || prev.scope || SCOPES.join(' '),
    expiresAt: tokenData.expires_in ? Date.now() + tokenData.expires_in * 1000 : prev.expiresAt || null,
    obtainedAt: Date.now(),
  };
}

async function getValidAccessToken() {
  const tokens = store.loadTokens();
  if (!tokens) return null;
  if (tokens.accessToken && !store.isTokenExpired(tokens)) return tokens.accessToken;
  if (!tokens.refreshToken) return null;
  const refreshed = await refreshAccessToken(tokens.refreshToken);
  const updated = tokensFromResponse(refreshed, tokens);
  store.saveTokens(updated);
  return updated.accessToken;
}

async function graphGet(pathname, accessToken) {
  const res = await fetch(GRAPH_BASE + pathname, {
    headers: { Authorization: 'Bearer ' + accessToken },
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  if (!res.ok) {
    const detail = (json.error && json.error.message) || text.slice(0, 300);
    throw new Error('Graph ' + pathname + ' HTTP ' + res.status + ' : ' + detail);
  }
  return json;
}

function publicUser(tokens) {
  if (!tokens) return null;
  const user = tokens.user || null;
  // Ne jamais exposer les tokens au frontend.
  return user ? { displayName: user.displayName || null, mail: user.mail || user.userPrincipalName || null } : null;
}

const router = express.Router();

// Etat OAuth temporaire (simple, mono-utilisateur). En production multi-user,
// utiliser un cookie signe / une session.
let pendingState = null;

// GET /api/auth/status -> { configured, authenticated, user }
router.get('/status', async function (req, res) {
  const configured = isConfigured();
  const tokens = store.loadTokens();
  if (!configured || !tokens) {
    return res.json({ configured: configured, authenticated: false, user: null });
  }
  let user = tokens.user || null;
  try {
    const accessToken = await getValidAccessToken();
    if (accessToken) {
      const me = await graphGet('/me', accessToken);
      user = {
        displayName: me.displayName || (user && user.displayName) || null,
        mail: me.mail || me.userPrincipalName || (user && user.mail) || null,
      };
      const latest = store.loadTokens();
      if (latest) { latest.user = user; store.saveTokens(latest); }
    }
  } catch (err) {
    console.error('[auth] /status :', err.message);
  }
  return res.json({ configured: configured, authenticated: Boolean(tokens.refreshToken || tokens.accessToken), user: user });
});

// GET /api/auth/login -> redirige vers la page de connexion Microsoft
router.get('/login', function (req, res) {
  if (!isConfigured()) {
    return res.redirect(frontendRedirect('not_configured'));
  }
  pendingState = crypto.randomBytes(16).toString('hex');
  return res.redirect(buildAuthUrl(pendingState));
});

// GET /api/auth/callback?code=...&state=... -> echange le code, stocke les tokens
router.get('/callback', async function (req, res) {
  const code = req.query.code;
  const state = req.query.state;
  const error = req.query.error;
  if (error) {
    console.error('[auth] callback erreur Microsoft :', error, req.query.error_description || '');
    return res.redirect(frontendRedirect('microsoft_error', { detail: req.query.error_description || error }));
  }
  if (!code) return res.redirect(frontendRedirect('missing_code'));
  if (pendingState && state && state !== pendingState) {
    return res.redirect(frontendRedirect('invalid_state'));
  }
  pendingState = null;
  try {
    const tokenData = await exchangeCodeForTokens(code);
    const tokens = tokensFromResponse(tokenData, null);
    store.saveTokens(tokens);
    let user = null;
    try {
      const me = await graphGet('/me', tokens.accessToken);
      user = {
        displayName: me.displayName || null,
        mail: me.mail || me.userPrincipalName || null,
      };
      tokens.user = user;
      store.saveTokens(tokens);
    } catch (err) {
      console.error('[auth] recuperation /me echouee :', err.message);
    }
    return res.redirect(frontendRedirect(null, { auth: 'success' }));
  } catch (err) {
    console.error('[auth] echange du code echoue :', err.message);
    return res.redirect(frontendRedirect('token_exchange_failed', { detail: err.message.slice(0, 200) }));
  }
});

// POST /api/auth/logout -> supprime les tokens stockes
router.post('/logout', function (req, res) {
  store.clearTokens();
  pendingState = null;
  return res.json({ ok: true });
});

// GET /api/drive -> infos du lecteur OneDrive de l'utilisateur connecte
router.get('/drive', async function (req, res) {
  if (!isConfigured()) return res.status(503).json({ error: 'auth_not_configured' });
  try {
    const accessToken = await getValidAccessToken();
    if (!accessToken) return res.status(401).json({ error: 'not_authenticated' });
    const drive = await graphGet('/me/drive', accessToken);
    return res.json({
      id: drive.id || null,
      name: drive.name || null,
      driveType: drive.driveType || null,
      quota: drive.quota || null,
    });
  } catch (err) {
    console.error('[auth] /drive :', err.message);
    return res.status(502).json({ error: 'graph_unavailable', detail: err.message });
  }
});

// GET /api/drive/root/children -> contenu de la racine OneDrive (preuve d'acces reel)
router.get('/drive/root/children', async function (req, res) {
  if (!isConfigured()) return res.status(503).json({ error: 'auth_not_configured' });
  try {
    const accessToken = await getValidAccessToken();
    if (!accessToken) return res.status(401).json({ error: 'not_authenticated' });
    const data = await graphGet('/me/drive/root/children', accessToken);
    const items = (data.value || []).map(function (item) {
      return {
        id: item.id,
        name: item.name,
        folder: Boolean(item.folder),
        size: item.size || null,
        lastModifiedDateTime: item.lastModifiedDateTime || null,
      };
    });
    return res.json({ items: items });
  } catch (err) {
    console.error('[auth] /drive/root/children :', err.message);
    return res.status(502).json({ error: 'graph_unavailable', detail: err.message });
  }
});

function buildBrowseGraphClient() {
  if (isFakeGraphEnabled()) {
    return {
      async listFolderChildren(folderPath) {
        if (!folderPath || folderPath === '/') {
          return [
            { id: 'd1', name: 'Documents', folder: true, size: null, lastModifiedDateTime: null, path: '/Documents' },
            { id: 'f1', name: 'fake.txt', folder: false, size: 13, lastModifiedDateTime: null, path: '/fake.txt' },
          ];
        }
        if (folderPath === '/Documents') {
          return [{ id: 'f2', name: 'note.txt', folder: false, size: 9, lastModifiedDateTime: null, path: '/Documents/note.txt' }];
        }
        return [];
      },
    };
  }
  var factory = require('./graphClient');
  return factory.createGraphClient({ getAccessToken: getValidAccessToken });
}

// GET /api/drive/browse?path=/Dossier -> enfants directs d'un dossier OneDrive
// (navigateur de dossiers cote frontend). Path absent => racine.
router.get('/drive/browse', async function (req, res) {
  var requested = String(req.query.path || '/');
  if (requested.indexOf('..') !== -1) {
    return res.status(400).json({ error: 'invalid_path', detail: "Le chemin ne doit pas contenir '..'" });
  }
  if (requested.charAt(0) !== '/') requested = '/' + requested;
  if (!isFakeGraphEnabled() && !isConfigured()) {
    return res.status(503).json({ error: 'auth_not_configured' });
  }
  try {
    var client = buildBrowseGraphClient();
    var listed = await client.listFolderChildren(requested);
    var items = listed.map(function (item) {
      return {
        id: item.id,
        name: item.name,
        folder: Boolean(item.folder),
        size: item.size != null ? item.size : null,
        lastModifiedDateTime: item.lastModifiedDateTime || null,
        path: item.path || ((requested === '/' ? '' : requested) + '/' + item.name),
      };
    });
    return res.json({ path: requested, items: items });
  } catch (err) {
    if (err.code === 'not_authenticated') {
      return res.status(401).json({ error: 'not_authenticated', detail: err.message });
    }
    console.error('[auth] /drive/browse :', err.message);
    return res.status(502).json({ error: 'graph_unavailable', detail: err.message });
  }
});

module.exports = router;
module.exports.isConfigured = isConfigured;
module.exports.getValidAccessToken = getValidAccessToken;
module.exports.graphGet = graphGet;
