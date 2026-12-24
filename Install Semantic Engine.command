#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22+ is required. Install it from https://nodejs.org and double-click this file again."
  read -r -p "Press Enter to close..."
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "Installing dependencies (first run only)..."
  npm ci
fi
if [ ! -f dist/setup.mjs ] || [ ! -f dist/obsidian-semantic-engine/main.js ]; then
  echo "Building Semantic Engine..."
  npm run build
fi
node dist/setup.mjs
