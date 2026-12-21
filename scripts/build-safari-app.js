// Builds the Safari Mac app for a release check.
// Generates safari/ only when the project is missing, so a local signing team is kept.
// Ad-hoc signs the app: CODE_SIGNING_ALLOWED=NO strips the App Sandbox entitlement,
// and Safari will not load an extension without it.
// DEVELOPMENT_TEAM, when set, is applied by xcode-setup and used for automatic signing.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const projectDir = path.join(root, 'safari', 'Stable Captions');
const project = path.join(projectDir, 'Stable Captions.xcodeproj');
const derived = path.join(root, 'dist', 'safari-build', 'DerivedData');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

function run(command, args, extraEnv = {}) {
  execFileSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

if (process.platform !== 'darwin') {
  throw new Error('The Safari app build needs macOS and Xcode.');
}

if (!fs.existsSync(project)) {
  run('npm', ['run', 'safari:xcode']);
} else {
  run('npm', ['run', 'safari:build']);
  run('node', ['scripts/xcode-setup.js']);
}

const team = process.env.DEVELOPMENT_TEAM;
const sign = team
  ? [`DEVELOPMENT_TEAM=${team}`, 'CODE_SIGN_STYLE=Automatic']
  : ['CODE_SIGN_IDENTITY=-', 'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=NO', 'DEVELOPMENT_TEAM='];

fs.rmSync(derived, { recursive: true, force: true });
run('xcodebuild', [
  '-project', project,
  '-scheme', 'Stable Captions',
  '-configuration', 'Release',
  '-destination', 'generic/platform=macOS',
  '-derivedDataPath', derived,
  ...sign,
  'build',
]);

const built = path.join(derived, 'Build', 'Products', 'Release', 'Stable Captions.app');
if (!fs.existsSync(built)) throw new Error('xcodebuild did not produce Stable Captions.app');

const app = path.join(root, 'dist', 'Stable Captions.app');
const zip = path.join(root, 'dist', `stable-captions-safari-app-${version}.zip`);
fs.rmSync(app, { recursive: true, force: true });
fs.rmSync(zip, { force: true });
// ditto keeps the bundle metadata and the ad-hoc signature.
execFileSync('ditto', [built, app]);
execFileSync('ditto', ['-c', '-k', '--keepParent', app, zip]);
console.log(`Staged ${path.relative(root, app)} and ${path.relative(root, zip)}`);
