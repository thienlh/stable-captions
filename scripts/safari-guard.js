// Run by `npm run safari:xcode` before the converter. Regenerating replaces the Xcode
// project in safari/ (its signing team, schemes and any edits), and an unsigned build is
// a new extension to Safari: its permissions and settings start over. So stop if a
// project is there, and warn when no signing team is given.
const fs = require('fs');
const path = require('path');

const project = path.join(__dirname, '..', 'safari', 'Stable Captions');

if (fs.existsSync(project)) {
  console.error([
    'safari/Stable Captions already exists; regenerating would replace it.',
    '- Changed, added or removed files in src/, fonts/ or icons/: `npm run safari:build`,',
    '  then build in Xcode (the project references those folders).',
    '- A new top-level file or folder: move safari/ aside, then run',
    '  `DEVELOPMENT_TEAM=<your team> npm run safari:xcode` again.',
  ].join('\n'));
  process.exit(1);
}
if (!process.env.DEVELOPMENT_TEAM) {
  console.warn('No DEVELOPMENT_TEAM: the project is unsigned, and Safari treats an unsigned build as a new extension.');
}
