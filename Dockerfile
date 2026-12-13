# Étape 1 : builder du frontend Angular
FROM node:22-alpine AS frontend-build
WORKDIR /app
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npx ng build --configuration production

# Étape 2 : image du backend Express
FROM node:22-alpine AS backend
WORKDIR /app
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/ ./
EXPOSE 3000
CMD ["node", "src/index.js"]

# Étape 3 : image frontend (nginx)
FROM nginx:alpine AS frontend
COPY --from=frontend-build /app/dist/onedrive-synchronizer-frontend/browser /usr/share/nginx/html
# Config nginx : template HTTPS (substitué au démarrage par l'entrypoint
# selon HTTPS_HOST_PORT) + fallback HTTP pur si aucun certificat n'est monté.
COPY nginx.conf.template /etc/nginx/nginx.conf.template
COPY nginx-http.conf /etc/nginx/nginx-http.conf
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh
EXPOSE 80 443
ENTRYPOINT ["/docker-entrypoint.sh"]
