// Load one TypeScript source file for a test, with its imports replaced by `dependencies`.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const metrics = require('../../scripts/lib/metric-definitions');

const nextServer = { NextResponse: { json: (body, options) => ({ body, options }) } };

function loadTs(relative, dependencies = {}) {
  const filename = path.join(__dirname, '..', '..', relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const available = { 'next/server': nextServer, '@/lib/metrics': metrics, '@/lib/http': http, ...dependencies };
  const compiled = { exports: {} };
  vm.runInNewContext(outputText, { module: compiled, exports: compiled.exports, URL, URLSearchParams, Date, console, process,
    require: name => {
      if (Object.hasOwn(available, name) && available[name]) return available[name];
      throw new Error(`Unexpected dependency: ${name}`);
    } }, { filename });
  return compiled.exports;
}

// Shared by every loaded module, so `instanceof RequestError` holds across them.
let http;
http = loadTs('src/lib/http.ts');

const loadCohort = (pool = { query: async () => ({ rows: [] }) }) => loadTs('src/lib/cohort.ts', { '@/lib/database': { pool } });

module.exports = { loadTs, loadCohort, http };
