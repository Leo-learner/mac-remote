// Copies xterm.js browser builds from web/node_modules into web/app/vendor (served only after login).
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const from = `${root}web/node_modules/@xterm/`, to = `${root}web/app/vendor/`;
const files = [
  ['xterm/lib/xterm.mjs', 'xterm.mjs'],
  ['xterm/css/xterm.css', 'xterm.css'],
  ['addon-unicode11/lib/addon-unicode11.mjs', 'addon-unicode11.mjs'],
  ['addon-webgl/lib/addon-webgl.mjs', 'addon-webgl.mjs'],
];

await rm(to, { recursive: true, force: true });
await mkdir(to, { recursive: true });
for (const [src, dst] of files) await cp(from + src, to + dst);
console.log(`copied ${files.length} files to web/app/vendor`);
