'use strict';
/**
 * Hostinger Node.js 24 (LiteSpeed lsnode.js) CommonJS entrypoint for @netbench/api.
 *
 * LiteSpeed loads the configured entry file synchronously via require(), so a CJS wrapper that
 * kicks off the compiled ESM bundle via dynamic import() avoids ERR_REQUIRE_ASYNC_MODULE while
 * preserving full NestJS decorator metadata emitted by tsc.
 */
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const mainUrl = pathToFileURL(path.join(__dirname, 'dist', 'main.js')).href;

import(mainUrl).catch((err) => {
  console.error('[netbench-api] Failed to start compiled server:', err);
  process.exitCode = 1;
});
