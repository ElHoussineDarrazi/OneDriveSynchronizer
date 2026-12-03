#!/bin/bash
# Script d'arrêt pour la machine host
pkill -f "node src/index.js" 2>/dev/null
pkill -f "ng serve" 2>/dev/null
echo "Services arrêtés"
