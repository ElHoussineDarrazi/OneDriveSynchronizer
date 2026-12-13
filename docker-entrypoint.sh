#!/bin/sh
# Entrypoint du frontend nginx.
#
# Choisit la configuration au demarrage, avant de lancer nginx :
# - Si un certificat TLS est monte dans /etc/nginx/certs (fullchain.pem +
#   privkey.pem), on genere /etc/nginx/conf.d/default.conf a partir de
#   nginx.conf.template en substituant ${HTTPS_HOST_PORT} (defaut 9443) :
#   le port 80 redirige en 301 vers HTTPS, le 443 sert l'application.
# - Sinon, fallback sur nginx-http.conf : HTTP pur sur le port 80,
#   aucun acces HTTPS (l'image reste utilisable telle quelle, ex. GHCR
#   sans certificat pour un test en dev/local).
#
# Variables :
# - HTTPS_HOST_PORT : port HOTE publie vers 443 (defaut 9443).
#   Doit correspondre au mapping de docker-compose.yml ("${HTTPS_HOST_PORT:-9443}:443").
set -eu

HTTPS_HOST_PORT="${HTTPS_HOST_PORT:-9443}"
export HTTPS_HOST_PORT

CERT_FILE="/etc/nginx/certs/fullchain.pem"
KEY_FILE="/etc/nginx/certs/privkey.pem"
TARGET="/etc/nginx/conf.d/default.conf"

if [ -f "$CERT_FILE" ] && [ -f "$KEY_FILE" ]; then
    echo "[entrypoint] Certificat TLS present : mode HTTPS (port hote $HTTPS_HOST_PORT -> 443 conteneur)."
    envsubst '${HTTPS_HOST_PORT}' < /etc/nginx/nginx.conf.template > "$TARGET"
else
    echo "[entrypoint] Aucun certificat TLS dans /etc/nginx/certs : mode HTTP pur (port 80, pas de redirection)."
    echo "[entrypoint] Pour activer le HTTPS, montez ./certs:/etc/nginx/certs:ro (voir README, section HTTPS)."
    cp /etc/nginx/nginx-http.conf "$TARGET"
fi

exec nginx -g 'daemon off;'
