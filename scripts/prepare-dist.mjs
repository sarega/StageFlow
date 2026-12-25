import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const dist = resolve(root, 'dist-web');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const items = ['index.html', 'styles.css', 'manifest.webmanifest', 'js', 'icons'];
for (const item of items) {
  cpSync(resolve(root, item), resolve(dist, item), { recursive: true });
}

console.log('Prepared dist-web/ for Tauri bundle');
