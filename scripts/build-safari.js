// Stages the Safari build in dist/safari (input for safari-web-extension-converter)
// and zips it (input for App Store Connect's packager). Differences from the
// Chrome/Firefox build:
// - The toolbar uses the monochrome glyph, which Safari renders as a template image
//   (grey, or the accent colour when the extension can run on the tab).
//   background.js swaps it for toolbar-*-off.png (the glyph with a slash) when switched off.
// - The popup adds popup-safari.css, its macOS look, and drops the shader backdrop that look hides.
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
  // Ensure liquid-glass.js stays loaded before overlay.js in every page-world entry.
  for (const script of manifest.content_scripts) {
    if (script.js?.includes('src/content/overlay.js') && !script.js.includes(LIQUID_GLASS)) {
      script.js.splice(script.js.indexOf('src/content/overlay.js'), 0, LIQUID_GLASS);
    }
  }
}

const POPUP = 'src/popup/popup.html';
const BACKDROP = ['src/vendor/paper-shaders.js', 'src/popup/backdrop.js'];

function transformPopup(html) {
  const swap = (text, from, to) => {
    if (!text.includes(from)) throw new Error(`${POPUP} no longer has ${from}`);
    return text.replace(from, to);
  };
  // Just the tags, not their line endings: a Windows checkout has CRLF.
  const styles = '<link rel="stylesheet" href="popup.css">';
  let out = swap(html, styles, `${styles}\n<link rel="stylesheet" href="popup-safari.css">`);
  out = swap(out, '<script src="../vendor/paper-shaders.js"></script>', '');
  return swap(out, '<script src="backdrop.js"></script>', '');
}

if (require.main === module) {
  stageExtension({
    target: 'safari', transformManifest, exclude: BACKDROP, transformFiles: { [POPUP]: transformPopup },
  });
}

module.exports = { transformManifest, transformPopup, LIQUID_GLASS };
