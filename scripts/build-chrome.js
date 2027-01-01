// Stages the Chrome Web Store zip in dist/. Same files as the Firefox build,
// without the Gecko manifest key and the event-page background (Chrome warns about both).
const { stageExtension } = require('./stage-extension.js');

stageExtension({
  target: 'chrome',
  exclude: ['src/popup/popup-safari.css'],
  transformManifest(manifest) {
    delete manifest.browser_specific_settings;
    delete manifest.background.scripts; // Firefox's event page; Chrome runs the service worker
  },
});
