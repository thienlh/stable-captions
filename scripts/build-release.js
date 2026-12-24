// Builds the store packages for one release and checks that each one matches
// manifest.json. On macOS with Xcode, also builds the Safari app.
// Usage: node scripts/build-release.js [--skip-tests] [--require-safari-app]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const args = new Set(process.argv.slice(2));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = manifest.version;

const SKIP = ['test/', 'playground/', 'design/', 'docs/', 'scripts/', 'site/', 'package.json', 'README.md'];

function run(command, commandArgs) {
  execFileSync(command, commandArgs, { cwd: root, stdio: 'inherit' });
}

function zipEntries(zip) {
  return execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
}

function zipManifest(zip) {
  return JSON.parse(execFileSync('unzip', ['-p', zip, 'manifest.json'], { encoding: 'utf8' }));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function checkPackage(target, zip, checkManifest) {
  assert(fs.existsSync(zip), `missing ${path.relative(root, zip)}`);
  const entries = zipEntries(zip);
  const packed = zipManifest(zip);
  assert(packed.version === version, `${target} zip version is ${packed.version}, expected ${version}`);
  assert(entries.includes('src/content/liquid-glass.js'), `${target} zip is missing Glass lens`);
  assert(entries.includes('manifest.json'), `${target} zip is missing manifest.json`);
  for (const name of SKIP) {
    assert(!entries.some((entry) => entry === name || entry.startsWith(name)), `${target} zip includes ${name}`);
  }
  assert(!entries.some((entry) => entry.endsWith('Caveat-Bold-new-free.woff2')), `${target} zip includes the site-only font`);
  checkManifest(packed);
  console.log(`Checked ${path.basename(zip)} (${entries.length} files)`);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function hasXcode() {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('xcrun', ['--find', 'safari-web-extension-converter'], { stdio: 'ignore' });
    execFileSync('xcodebuild', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function plist(app, key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
}

function checkSafariApp(app) {
  assert(fs.existsSync(app), 'missing dist/Stable Captions.app');
  assert(plist(app, 'CFBundleShortVersionString') === version, 'Safari app marketing version does not match the manifest');
  assert(plist(app, 'CFBundleVersion') === version, 'Safari app build number does not match the manifest');
  assert(plist(app, 'CFBundleIdentifier') === 'fun.thien.stablecaptions', 'Safari app bundle id is wrong');
  const extension = path.join(app, 'Contents', 'PlugIns', 'Stable Captions Extension.appex');
  const packed = JSON.parse(fs.readFileSync(path.join(extension, 'Contents', 'Resources', 'manifest.json'), 'utf8'));
  assert(packed.version === version, 'Safari extension version does not match the manifest');
  assert(packed.action.default_icon['16'] === 'icons/toolbar-16.png', 'Safari app is missing the template toolbar icon');
  assert(fs.existsSync(path.join(extension, 'Contents', 'Resources', 'src', 'content', 'liquid-glass.js')), 'Safari app is missing Glass lens');
  const entitlements = execFileSync('codesign', ['-d', '--entitlements', ':-', app], { encoding: 'utf8' });
  assert(entitlements.includes('com.apple.security.app-sandbox'), 'Safari app is missing the App Sandbox entitlement');
  console.log(`Checked Stable Captions.app (${version})`);
}

if (pkg.version !== version) {
  throw new Error(`package.json is ${pkg.version} and manifest.json is ${version}`);
}

if (!args.has('--skip-tests')) run('npm', ['test']);
run('npm', ['run', 'firefox:lint']);
run('npm', ['run', 'chrome:build']);
run('npm', ['run', 'firefox:build']);
run('npm', ['run', 'safari:build']);

const chromeZip = path.join(root, 'dist', `stable-captions-chrome-${version}.zip`);
const firefoxZip = path.join(root, 'dist', `stable-captions-firefox-${version}.zip`);
const safariZip = path.join(root, 'dist', `stable-captions-safari-${version}.zip`);

checkPackage('chrome', chromeZip, (packed) => {
  assert(!packed.browser_specific_settings, 'Chrome zip still has the Gecko manifest key');
  assert(packed.background.service_worker === 'src/background.js', 'Chrome zip is not using the service worker');
  assert(!packed.background.scripts, 'Chrome zip still has the Firefox event page');
});
checkPackage('firefox', firefoxZip, (packed) => {
  assert(packed.browser_specific_settings?.gecko?.id === 'stable-captions@thien.fun', 'Firefox zip is missing the add-on id');
  assert(Array.isArray(packed.background.scripts), 'Firefox zip is missing the event page');
});
checkPackage('safari', safariZip, (packed) => {
  assert(!packed.browser_specific_settings, 'Safari zip still has the Gecko manifest key');
  assert(!packed.background.service_worker, 'Safari zip still has the Chrome service worker');
  assert(packed.background.persistent === false, 'Safari zip background is not a non-persistent event page');
  assert(packed.action.default_icon['16'] === 'icons/toolbar-16.png', 'Safari zip is missing the template toolbar icon');
});

const artifacts = [chromeZip, firefoxZip, safariZip];
const wantApp = args.has('--require-safari-app') || hasXcode();
if (args.has('--require-safari-app') && !hasXcode()) {
  throw new Error('Safari app build requested, but Xcode and safari-web-extension-converter are not available.');
}
if (wantApp) {
  run('npm', ['run', 'safari:app']);
  const app = path.join(root, 'dist', 'Stable Captions.app');
  const appZip = path.join(root, 'dist', `stable-captions-safari-app-${version}.zip`);
  checkSafariApp(app);
  assert(fs.existsSync(appZip), `missing ${path.relative(root, appZip)}`);
  artifacts.push(appZip);
} else {
  console.log('Skipped the Safari app build (needs macOS and Xcode). The Safari zip is ready for App Store Connect’s packager.');
}

const sums = artifacts.map((file) => `${sha256(file)}  ${path.basename(file)}`).join('\n') + '\n';
fs.writeFileSync(path.join(root, 'dist', 'SHA256SUMS'), sums);
console.log(`Release ${version} packages are in dist/`);
