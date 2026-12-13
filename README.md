# OneDriveSynchronizer

Synchronise le contenu de OneDrive vers le serveur local (NAS / CasaOS), en
miroir du chemin OneDrive complet.

## Structure
- `backend/` : API Express (Node.js) — authentification Microsoft + synchronisation OneDrive (Microsoft Graph)
- `frontend/` : application Angular (login Microsoft, navigateur OneDrive, configuration et lancement de la synchro)

## Démarrage rapide (local)
Backend : `cd backend && npm install && npm start`
Frontend : `cd frontend && npm install && npm start` (port 4200, proxy `/api/` à configurer vers le backend si besoin)

### Tests backend
```bash
cd backend && npm test
# node --test : stores, moteur de synchro (faux Graph en mémoire), routes HTTP
```

## Installation sur CasaOS (Docker)

### Méthode 1 : via l'interface CasaOS (recommandée)
1. Copier le dossier du projet sur le NAS CasaOS
2. Dans l'interface CasaOS (Docker), cliquer sur "Ajouter un service" et choisir **Fichier** (ou collez le contenu)
3. Sélectionner le fichier `casaos.json` → l'interface configure automatiquement les services backend et frontend
4. L'application sera accessible sur https://<NAS>:9443 (HTTPS auto-signé, voir « HTTPS » ci-dessous ; http://<NAS>:8080 redirige vers HTTPS)

### Méthode 2 : ligne de commande (docker compose)
Depuis le dossier du projet sur le NAS :
```bash
docker compose up -d
```
Le docker-compose build les images localement (voir `Dockerfile` multi-stage). Pour utiliser les images pré-construites GHCR, remplacez les blocs `build:` par `image: ghcr.io/elhoussinedarrazi/onedrive-synchronizer:backend` / `:frontend`.

### Services
- **backend** : API Express (port 3000)
- **frontend** : interface Angular servée par nginx (HTTP 8080 → redirection HTTPS, HTTPS 9443), avec proxy `/api/` vers le backend

### HTTPS (recommandé, certificat auto-signé pour l'IP du NAS)

Le frontend nginx sert le HTTPS sur le port hôte **9443** (défaut ; le 8443 est souvent déjà pris par Pi-hole sur CasaOS/DietPi) et redirige le HTTP 8080 vers HTTPS. Le certificat est **auto-signé pour l'IP LAN du NAS** : le navigateur affichera un avertissement « connexion non privée » la première fois — cliquer sur « Avancer / Continuer » une seule fois suffit. La clé privée est générée **sur le NAS** et n'est jamais transmise ni commitée (`certs/` est dans `.gitignore` et exclu de l'archive de `deploy-ssh.py`).

Génération du certificat sur le NAS (à faire une seule fois) :

```bash
mkdir -p ./certs
openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
  -keyout ./certs/privkey.pem -out ./certs/fullchain.pem \
  -subj '/CN=<IP-DU-NAS>' \
  -addext 'subjectAltName=IP:<IP-DU-NAS>,DNS:localhost,IP:127.0.0.1'
chmod 600 ./certs/privkey.pem && chmod 644 ./certs/fullchain.pem
docker compose up -d --build
```

- Port hôte HTTPS configurable via `HTTPS_HOST_PORT` (`.env` à côté du compose, défaut 9443) ; il doit rester cohérent avec `FRONTEND_URL=https://<NAS>:<HTTPS_HOST_PORT>`.
- `REDIRECT_URI` : si le callback OAuth passe par le proxy HTTPS du frontend, enregistrer **`https://<NAS>:<HTTPS_HOST_PORT>/api/auth/callback`** dans Microsoft Entra (plateforme Web), puis mettre exactement la même valeur dans le `.env` du NAS — les deux doivent être **identiques au caractère près**. Garder l'ancien `http://<NAS>:3000/api/auth/callback` enregistré pendant la transition, puis le retirer une fois le login vérifié.
- **Sans certificat** monté dans `./certs`, le conteneur bascule automatiquement en **HTTP pur** sur le port 80 (fallback `nginx-http.conf`) : l'image GHCR reste utilisable telle quelle en dev/test, sans openssl ni volume.
- Implémentation : `nginx.conf.template` est substitué au démarrage par `docker-entrypoint.sh` (`${HTTPS_HOST_PORT}`), aucun rebuild nécessaire pour changer de port.

### Fichiers Docker
- `Dockerfile` : build multi-stage (backend + frontend)
- `docker-compose.yml` : orchestration (build local)
- `nginx.conf.template` : configuration nginx HTTPS (template, substitué au démarrage)
- `nginx-http.conf` : fallback HTTP pur si aucun certificat n'est monté
- `docker-entrypoint.sh` : choisit HTTPS (certs présents) ou HTTP au démarrage du frontend
- `casaos.json` : configuration pour l'interface CasaOS
- `install.sh` : instructions d'installation

### Volumes et dossier de synchronisation
Le backend persiste son état dans `/app/data` (volume `./backend/data`) :
tokens Microsoft (`tokens.json`), configuration de synchro (`config.json`)
et état du delta Graph (`state.json`), tous en permissions `0600`.

Les fichiers téléchargés sont écrits sous `SYNC_DIR` (défaut dans le
conteneur : `/app/sync`), monté depuis le chemin hôte
`ONEDRIVE_SYNC_HOST_DIR` (défaut : `./sync` à côté du compose). Exemple NAS :

```bash
ONEDRIVE_SYNC_HOST_DIR=/volume1/docker/OneDriveSync docker compose up -d
```

Sémantique (miroir) : le chemin OneDrive complet est reproduit sous
`SYNC_DIR[/<targetSubdir>]`. Source `/Documents`, fichier `doc.txt` →
`SYNC_DIR/Documents/doc.txt`.

### Fonctionnalités de l'application
- Page de login avec bouton "Se connecter avec Microsoft" (OAuth 2.0 Microsoft / Entra ID, tenant `consumers` = comptes personnels)
- Après login : **navigateur OneDrive** (parcours des dossiers, sélection de la source)
- Configuration de la synchronisation : dossier source OneDrive, sous-dossier cible local optionnel, application ou non des suppressions distantes
- Lancement manuel de la synchro (+ « Forcer un rescan complet ») et affichage du statut du dernier run

### Synchronisation (backend)
Le moteur (`backend/src/syncEngine.js`) utilise le **delta Graph**
(`GET /me/drive/root:/<dossier>:/delta`) : chaque run ne traite que les
changements récents. Le `deltaLink` est persisté dans `state.json` et
invalidé automatiquement si la configuration change.

Garanties :
- Téléchargement vers `<fichier>.part` puis rename atomique, contrôle de taille
- Anti path-traversal : les noms distants sont nettoyés (`backend/src/safePath.js`) et tout chemin hors de `SYNC_DIR` est rejeté
- Fichiers inchangés sautés par comparaison de taille (skip rapide)
- Suppressions distantes appliquées en local uniquement si `includeDeleted` est activé

Endpoints backend :
| Méthode | Route | Rôle |
|---------|-------|------|
| GET | `/api/auth/login` | Redirection vers la connexion Microsoft |
| GET | `/api/auth/callback` | Retour OAuth, stockage des tokens |
| GET | `/api/auth/status` | `{ configured, authenticated, user }` |
| POST | `/api/auth/logout` | Suppression des tokens |
| GET | `/api/drive` | Infos du lecteur OneDrive |
| GET | `/api/drive/root/children` | Contenu de la racine |
| GET | `/api/drive/browse?path=/Dossier` | Enfants directs d'un dossier (navigateur UI) |
| GET | `/api/sync/config` | `{ config }` courante (ou `null`) |
| POST | `/api/sync/config` | Persiste `{ sourcePath, targetSubdir, includeDeleted }` |
| GET | `/api/sync/status` | `{ running, config, syncDir, lastRunAt, lastStats, lastErrors, hasDeltaLink }` |
| POST | `/api/sync/run` | Lance un run (corps optionnel : `{ forceFull: true }` pour un rescan complet) |
| POST | `/api/sync/run?async=1` | Lance en arrière-plan (202), progression via SSE |
| POST | `/api/sync/cancel` | Annule le run async en cours |
| GET | `/api/sync/events` | Flux SSE de progression en temps réel |
| GET | `/api/sync/history` | Historique des runs |
| GET | `/api/health` | `ok` |

#### Limites connues du MVP
- Déclenchement manuel uniquement (pas de planification automatique ni de webhook temps réel)
- Skip par **taille** uniquement (un fichier modifié sans changement de taille n'est pas re-téléchargé) ; le rescan complet force tout
- Pas de reprise des gros fichiers interrompus (le `.part` est simplement retéléchargé au run suivant)
- Mono-utilisateur (un seul compte Microsoft à la fois)

### Authentification Microsoft (obligatoire pour OneDrive)

Sans inscription d'application Microsoft, le bouton de connexion renvoie une erreur
(`authError=not_configured`, affichée dans l'interface). Procédure unique, sur
https://entra.microsoft.com (ou https://portal.azure.com → Microsoft Entra ID) :

1. **Nouvelle inscription** → nom libre (ex. `OneDriveSynchronizer`), types de comptes :
   **« Comptes personnels Microsoft uniquement »** (`consumers`).
2. **Plateforme** : *Application web* → Redirect URI (type **Web**) :
   `http://192.168.1.118:3000/api/auth/callback`
   (adapter l'IP/domaine si le NAS change d'adresse).
3. **Certificats et secrets** → *Nouveau secret client* (24 mois) : **copiez la valeur
   immédiatement** (elle ne sera plus affichée).
4. **Autorisations d'API** → *Microsoft Graph* → *Autorisations déléguées*, cochez :
   `openid`, `profile`, `offline_access`, `User.Read`, `Files.ReadWrite.All`.
   (Sur un compte personnel, pas de bouton « Accorder un consentement admin ».)
5. Notez l'**ID d'application (client)** sur la page *Vue d'ensemble*.

Configuration du backend (voir `backend/.env.example`) : dans le fichier `.env`
à côté de `docker-compose.yml` sur le NAS (jamais commité) :

```env
MICROSOFT_CLIENT_ID=<ID d'application>
MICROSOFT_CLIENT_SECRET=*** du secret client>
MICROSOFT_TENANT=consumers
REDIRECT_URI=http://192.168.1.118:3000/api/auth/callback
FRONTEND_URL=http://192.168.1.118:8080
SYNC_DIR=/app/sync
ONEDRIVE_SYNC_HOST_DIR=/volume1/docker/OneDriveSync
```

ou en variables d'environnement du service `backend` dans `docker-compose.yml`.
Les tokens (dont le *refresh token*, indispensable à la synchro en tâche de fond)
sont stockés dans `backend/data/tokens.json` (volume Docker, permissions 600).

### Images Docker (GHCR)
L'image est publiée automatiquement sur GitHub Container Registry :
- `ghcr.io/elhoussinedarrazi/onedrive-synchronizer:backend`
- `ghcr.io/elhoussinedarrazi/onedrive-synchronizer:frontend`

### Rendre l'image publique (si nécessaire)

Si l'image est privée, rendez-la publique :
1. Allez sur https://github.com/settings/packages
2. Trouvez la package "onedrive-synchronizer"
3. Cliquez sur "Make public"

Tags disponibles :
- `ghcr.io/elhoussinedarrazi/onedrive-synchronizer:backend`
- `ghcr.io/elhoussinedarrazi/onedrive-synchronizer:frontend`
- `ghcr.io/elhoussinedarrazi/onedrive-synchronizer:latest`
