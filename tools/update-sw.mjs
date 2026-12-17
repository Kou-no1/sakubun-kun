/** sw.js のファイル一覧と版を、今の中身から作り直す：npm run sw */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
export const PATHS = [
  './', './src/styles.css', './src/ui.js', './src/sync.js', './src/layout.js', './src/storage.js', './src/offline.js',
];
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function buildFiles(read = (path) => readFileSync(new URL(path, root))) {
  const files = Object.fromEntries(PATHS.map((p) => [p, sha256(read(p === './' ? './index.html' : p))]));
  return { files, version: sha256(JSON.stringify(files)).slice(0, 12) };
}

export function fileBlock({ files, version }) {
  const rows = Object.entries(files).map(([p, hash]) => `  '${p}': '${hash}',`).join('\n');
  return `const VERSION = '${version}';\nconst FILES = {\n${rows}\n};\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = new URL('sw.js', root);
  const built = buildFiles();
  const before = readFileSync(file, 'utf8');
  const after = before.replace(/(\/\/ <files>.*\n)[\s\S]*?(\/\/ <\/files>)/, (_, a, b) => a + fileBlock(built) + b);
  if (after !== before) writeFileSync(file, after);
  console.log(`${after === before ? '変更なし' : '更新しました'}: ${built.version}`);
}
