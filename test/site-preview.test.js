const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'site/index.html'), 'utf8');

function metaContent(attr, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<meta\\s+${attr}="${escaped}"\\s+content="([^"]+)">`);
  return html.match(re)?.[1] ?? null;
}

function pngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    `${path.basename(filePath)} is a PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('site/index.html declares Open Graph and Twitter link-preview metadata with absolute URLs', () => {
  assert.match(html, /<link rel="canonical" href="https:\/\/stable\.monster\/">/);
  assert.match(html, /<link rel="apple-touch-icon" href="icon\.png">/);

  assert.equal(metaContent('property', 'og:type'), 'website');
  assert.equal(metaContent('property', 'og:site_name'), 'Stable Captions');
  assert.equal(metaContent('property', 'og:url'), 'https://stable.monster/');
  assert.ok(metaContent('property', 'og:title'));
  assert.ok(metaContent('property', 'og:description'));
  assert.equal(metaContent('property', 'og:image'), 'https://stable.monster/og.png');
  assert.equal(metaContent('property', 'og:image:type'), 'image/png');
  assert.equal(metaContent('property', 'og:image:width'), '1200');
  assert.equal(metaContent('property', 'og:image:height'), '630');
  assert.ok(metaContent('property', 'og:image:alt'));

  assert.equal(metaContent('name', 'twitter:card'), 'summary_large_image');
  assert.equal(metaContent('name', 'twitter:title'), metaContent('property', 'og:title'));
  assert.equal(metaContent('name', 'twitter:description'), metaContent('property', 'og:description'));
  assert.equal(metaContent('name', 'twitter:image'), 'https://stable.monster/og.png');
  assert.equal(metaContent('name', 'twitter:image:alt'), metaContent('property', 'og:image:alt'));
});

test('site/og.png matches the declared 1200x630 dimensions and is published by build-site.js', () => {
  const ogPath = path.join(root, 'site/og.png');
  const dims = pngDimensions(ogPath);
  assert.deepEqual(dims, {
    width: Number(metaContent('property', 'og:image:width')),
    height: Number(metaContent('property', 'og:image:height')),
  });

  execFileSync(process.execPath, [path.join(root, 'scripts/build-site.js')]);
  const builtOg = path.join(root, '_site/og.png');
  assert.ok(fs.existsSync(builtOg), '_site/og.png is published');
  assert.deepEqual(fs.readFileSync(builtOg), fs.readFileSync(ogPath));
});
