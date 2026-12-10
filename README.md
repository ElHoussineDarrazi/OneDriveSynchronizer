# OneDriveSynchronizer

Synchronise le contenu de OneDrive vers le serveur local.

## Structure
- `backend/` : API Express (Node.js) — synchronisation avec OneDrive
- `frontend/` : application Angular

## Démarrage rapide (local)
Backend : `cd backend && npm install && npm start`
Frontend : `cd frontend && npm install && npm start` (port 4200)

## Installation sur CasaOS (Docker)

### Méthode 1 : via l'interface CasaOS (recommandée)
1. Copier le dossier du projet sur le NAS CasaOS
2. Dans l'interface CasaOS (Docker), cliquer sur "Ajouter un service" et choisir **Fichier** (ou collez le contenu)
3. Sélectionner le fichier `casaos.json` → l'interface configure automatiquement les services backend et frontend
4. L'application sera accessible sur http://<NAS>:8080

### Méthode 2 : ligne de commande (docker compose)
Depuis le dossier du projet sur le NAS :
```bash
docker compose up -d
```
Le docker-compose utilise les images pré-construites depuis GHCR (tags `:backend` et `:frontend`). Pour forcer le build local :
```bash
docker compose up --build -d
```

### Services
- **backend** : API Express (port 3000)
- **frontend** : interface Angular servée par nginx (port 8080), avec proxy `/api/` vers le backend

### Fichiers Docker
- `Dockerfile` : build multi-stage (backend + frontend)
- `docker-compose.yml` : orchestration (images GHCR + build local en fallback)
- `nginx.conf` : configuration nginx (serveur statique + proxy /api/)
- `casaos.json` : configuration pour l'interface CasaOS
- `install.sh` : instructions d'installation

### Fonctionnalités de l'application
- Page de login avec bouton "Se connecter avec Microsoft" (OAuth 2.0 Microsoft / Entra ID, tenant `consumers` = comptes personnels)
- Après login : configuration de la synchronisation (choix du dossier source OneDrive et du dossier cible local)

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
```

ou en variables d'environnement du service `backend` dans `docker-compose.yml`.
Les tokens (dont le *refresh token*, indispensable à la synchro en tâche de fond)
sont stockés dans `backend/data/tokens.json` (volume Docker, permissions 600).

Endpoints backend : `GET /api/auth/login` · `GET /api/auth/callback` ·
`GET /api/auth/status` · `POST /api/auth/logout` · `GET /api/drive` ·
`GET /api/drive/root/children`.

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
