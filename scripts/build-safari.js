// Stages the Safari build in dist/safari (input for safari-web-extension-converter)
// and zips it (input for App Store Connect's packager). Differences from the
// Chrome/Firefox build:
// - The toolbar uses the monochrome glyph, which Safari renders as a template image
//   (grey, or the accent colour when the extension can run on the tab).
//   background.js swaps it for toolbar-*-off.png (the glyph with a slash) when switched off.
// - Liquid glass: the Frosted panel is drawn in WebGL (src/content/liquid-glass.js),
//   which costs a GPU pass per video frame, so it ships on Apple devices only.
const { stageExtension } = require('./stage-extension.js');

const LIQUID_GLASS = 'src/content/liquid-glass.js';

function transformManifest(manifest) {
  manifest.action.default_icon = {
    16: 'icons/toolbar-16.png',
    19: 'icons/toolbar-19.png',
    32: 'icons/toolbar-32.png',
    38: 'icons/toolbar-38.png',
    48: 'icons/toolbar-48.png',
  };
  delete manifest.browser_specific_settings; // Gecko-only
  // The toolbar-icon script runs as an event page, as on Firefox: Safari requires
  // MV3 background pages to be non-persistent.
  delete manifest.background.service_worker;
  manifest.background.persistent = false;
  // Before overlay.js, in the same page world, so the overlay finds YTSC.LiquidGlass.
  const page = manifest.content_scripts.find((script) => script.js.includes('src/content/overlay.js'));
  if (!page.js.includes(LIQUID_GLASS)) page.js.splice(page.js.indexOf('src/content/overlay.js'), 0, LIQUID_GLASS);
}

if (require.main === module) stageExtension({ target: 'safari', transformManifest });

module.exports = { transformManifest, LIQUID_GLASS };
