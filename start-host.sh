#!/bin/bash
# Script d'installation pour la machine host
# Démarrage/arrêt des services backend (Express) et frontend (Angular)

# Démarrer le backend
cd /opt/data/OneDriveSynchronizer/backend
setsid nohup node src/index.js > /tmp/backend.log 2>&1 &
echo "Backend démarré sur http://localhost:3000"

# Démarrer le frontend (Angular dev server)
cd /opt/data/OneDriveSynchronizer/frontend
setsid nohup npx ng serve --host 0.0.0.0 --port 4200 > /tmp/frontend.log 2>&1 &
echo "Frontend démarré sur http://localhost:4200"

# Attendre que le backend soit prêt
sleep 3
curl -s http://localhost:3000/api/health
echo ""
