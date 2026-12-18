const { copyFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

const worker = join(__dirname, '..', 'node_modules', 'maplibre-gl', 'dist', 'maplibre-gl-worker.mjs');
const destination = join(__dirname, '..', 'public', 'vendor');
mkdirSync(destination, { recursive: true });
copyFileSync(worker, join(destination, 'maplibre-gl-worker.mjs'));
