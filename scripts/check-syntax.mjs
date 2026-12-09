import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;

function collectJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === '.git' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectJsFiles(full, out);
    else if (entry.endsWith('.js') || entry.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
if (!manifest.display_name || !manifest.js || !manifest.css || !manifest.generate_interceptor) {
  throw new Error('manifest.json missing required fields');
}

for (const file of collectJsFiles(ROOT)) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

console.log('Syntax & manifest check passed.');
