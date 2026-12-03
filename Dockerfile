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
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
