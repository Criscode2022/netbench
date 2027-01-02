import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const distDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

/** Point compiled API JS at compiled `@netbench/engine/dist` so plain Node 24 runs without tsx. */
function rewriteDir(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      rewriteDir(full);
      continue;
    }
    if (!name.endsWith('.js')) continue;
    const before = readFileSync(full, 'utf8');
    const after = before.replace(/(from\s+['"])@netbench\/engine(['"])/g, '$1@netbench/engine/dist$2');
    if (after !== before) writeFileSync(full, after, 'utf8');
  }
}

rewriteDir(distDir);
