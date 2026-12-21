const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const { scripts } = JSON.parse(read('package.json'));
const manifest = JSON.parse(read('manifest.json'));
const pkg = JSON.parse(read('package.json'));

test('manifest.json and package.json carry the same release version', () => {
  assert.equal(pkg.version, manifest.version);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test('the release build packages Chrome, Firefox, and Safari', () => {
  assert.equal(scripts['firefox:build'], 'node scripts/build-firefox.js');
  assert.equal(scripts['safari:app'], 'node scripts/build-safari-app.js');
  assert.equal(scripts['release:build'], 'node scripts/build-release.js');
  const firefox = read('scripts/build-firefox.js');
  assert.match(firefox, /stable-captions-firefox-\$\{version\}\.zip/);
  const release = read('scripts/build-release.js');
  for (const target of ['chrome', 'firefox', 'safari']) {
    assert.match(release, new RegExp(`stable-captions-${target}-\\$\\{version\\}\\.zip`));
  }
  assert.match(release, /stable-captions-safari-app-\$\{version\}\.zip/);
});

test('safari:xcode does not prompt, and the Safari build number follows the manifest version', () => {
  assert.match(scripts['safari:xcode'], /--no-prompt/);
  assert.ok(!/--force/.test(scripts['safari:xcode']));
  const setup = read('scripts/xcode-setup.js');
  assert.match(setup, /CURRENT_PROJECT_VERSION = \$\{version\}/);
  assert.match(setup, /"CURRENT_PROJECT_VERSION": "\$\{version\}"/);
});

test('CI builds the store packages and the Safari app', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /npm run release:build -- --skip-tests/);
  assert.match(ci, /--require-safari-app/);
  assert.match(ci, /runs-on: macos-latest/);
  const release = read('.github/workflows/release.yml');
  assert.match(release, /tags: \['v\*'\]/);
  assert.match(release, /gh release create/);
  assert.match(release, /stable-captions-safari-app/);
});
