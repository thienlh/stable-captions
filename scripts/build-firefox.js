// Builds the Firefox Add-ons zip and names it like the Chrome and Safari release
// zips. web-ext names the file from the manifest name (stable_captions-<version>.zip).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const ignore = [
  '.context', 'dist', '_site', 'site', 'test', 'playground', 'design', 'docs',
  'scripts', 'safari', 'package.json', 'README.md', 'fonts/Caveat-Bold-new-free.woff2',
];

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
execFileSync('npx', [
  '--yes', 'web-ext', 'build',
  '--source-dir', root,
  '--artifacts-dir', path.join(root, 'dist'),
  '--overwrite-dest',
  '--ignore-files', ...ignore,
], { cwd: root, stdio: 'inherit' });

const built = path.join(root, 'dist', `stable_captions-${version}.zip`);
const named = path.join(root, 'dist', `stable-captions-firefox-${version}.zip`);
if (!fs.existsSync(built)) throw new Error(`web-ext did not write ${path.relative(root, built)}`);
fs.rmSync(named, { force: true });
fs.renameSync(built, named);
console.log(`Staged ${path.relative(root, named)}`);
