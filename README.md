# OneDriveSynchronizer

Synchronise le contenu de OneDrive vers le serveur local.

## Structure
- `backend/` : API Express (Node.js) — synchronisation avec OneDrive
- `frontend/` : application Angular

## Démarrage rapide (local)
Backend : `cd backend && npm install && npm start`
Frontend : `cd frontend && npm install && npm start` (port 4200)

## Installation sur CasaOS (Docker)
Le projet est dockerisé (Dockerfile multi-stage : build Angular + backend Express + nginx).

Fichiers :
- `Dockerfile` : build des étapes backend et frontend
- `docker-compose.yml` : orchestre backend (port 3000) et frontend (port 8080)
- `nginx.conf` : sert le frontend et proxifie `/api/` vers le backend

Pour installer sur CasaOS :
1. Copier le dossier du projet sur le NAS CasaOS
2. Dans l'interface CasaOS, créer un conteneur Docker avec :
   - Image : construire depuis le dossier (Dockerfile + docker-compose.yml)
   - ou lancer `docker compose up -d` depuis le dossier
3. Accéder à l'application sur http://<NAS>:8080

L'application comporte :
- Page de login avec bouton "Se connecter avec Microsoft"
- Après login : configuration de la synchronisation (choix du dossier source OneDrive et du dossier cible local)
