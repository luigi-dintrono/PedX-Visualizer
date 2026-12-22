#!/usr/bin/env node
// Copy Cesium's prebuilt bundle, workers and static files to public/cesium. The app loads
// the bundle with a <script> tag (see src/components/Globe.tsx) because bundlers break on
// Cesium's module graph. All parts must come from the same version.
//
// Runs after install and before dev and build. npm skips postinstall when a single package
// is added or updated, so an updated cesium would otherwise keep serving the old bundle.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = path.join(root, 'node_modules', 'cesium', 'Build', 'Cesium');
const target = path.join(root, 'public', 'cesium');

fs.rmSync(target, { recursive: true, force: true });
for (const entry of ['Cesium.js', 'Assets', 'ThirdParty', 'Widgets', 'Workers']) {
  // Throws when an entry is missing, so a build cannot succeed without a working globe.
  fs.cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
}
console.log(`Copied Cesium ${require(path.join(root, 'node_modules', 'cesium', 'package.json')).version} to public/cesium`);
