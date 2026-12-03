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
- Page de login avec bouton "Se connecter avec Microsoft"
- Après login : configuration de la synchronisation (choix du dossier source OneDrive et du dossier cible local)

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
