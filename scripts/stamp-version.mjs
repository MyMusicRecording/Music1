import { readFileSync, writeFileSync } from 'node:fs';

const manifest = new URL('../package.json', import.meta.url);
const page = new URL('../index.html', import.meta.url);
const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
const html = readFileSync(page, 'utf8');
const versionLabel = /(<span id="app-version">)[^<]*(<\/span>)/;

if (!versionLabel.test(html)) throw new Error('The app version label is missing.');

const updated = html.replace(versionLabel, (_match, open, close) => open + version + close);
if (updated !== html) writeFileSync(page, updated);
