// Stages the Chrome Web Store zip in dist/. Same files as the Firefox build,
// without the Gecko manifest key and the event-page background (Chrome warns about both).
// Liquid glass is Safari-only (see build-safari.js), so its script stays out.
const { stageExtension } = require('./stage-extension.js');
const { LIQUID_GLASS } = require('./build-safari.js');

stageExtension({
  target: 'chrome',
  exclude: [LIQUID_GLASS],
  transformManifest(manifest) {
    delete manifest.browser_specific_settings;
    delete manifest.background.scripts; // Firefox's event page; Chrome runs the service worker
  },
});
