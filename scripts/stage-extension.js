// Shared staging and zipping for Chromium and Safari extension builds.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const SKIP_ROOT = new Set([
  'safari', 'dist', 'node_modules', '_site', 'site',
  'test', 'playground', 'design', 'docs', 'scripts', 'package.json', 'README.md',
]);
// Site-only font (site/index.html); the popup uses Caveat-Bold-picked.woff2.
const SKIP_FILES = new Set([
  path.join(root, 'fonts', 'Caveat-Bold-new-free.woff2'),
]);

// exclude: extra files (relative to the repo root) this build leaves out.
function stageExtension({ target, transformManifest, exclude = [] }) {
  const out = path.join(root, 'dist', target);
  const skip = new Set([...SKIP_FILES, ...exclude.map((file) => path.join(root, file))]);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  for (const name of fs.readdirSync(root)) {
    if (SKIP_ROOT.has(name) || name.startsWith('.')) continue;
    fs.cpSync(path.join(root, name), path.join(out, name), {
      recursive: true,
      filter: (src) => path.basename(src) !== '.DS_Store' && !skip.has(src),
    });
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  transformManifest(manifest);
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const zip = path.join(root, 'dist', `stable-captions-${target}-${manifest.version}.zip`);
  fs.rmSync(zip, { force: true });
  execFileSync('zip', ['-qr', '-X', zip, '.'], { cwd: out });
  console.log(`Staged ${path.relative(root, out)}/ and ${path.relative(root, zip)}`);
}

module.exports = { stageExtension };
