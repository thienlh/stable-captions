/**
 * Renders design/og.html to site/og.png (1200x630) using headless Chrome.
 * Usage: node scripts/render-og.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const root = path.join(__dirname, '..');
const out = path.join(root, 'site/og.png');
const chromeCandidates = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
].filter(Boolean);

const chrome = chromeCandidates.find((p) => !p.includes('/') || fs.existsSync(p));
if (!chrome) {
  console.error('Could not find Chrome/Chromium. Set CHROME_PATH and try again.');
  process.exit(1);
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.css': 'text/css; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
  const fp = path.resolve(root, rel);
  if (!fp.startsWith(root + path.sep) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  execFile(chrome, [
    '--headless=new',
    '--force-device-scale-factor=1',
    '--window-size=1200,630',
    '--hide-scrollbars',
    `--screenshot=${out}`,
    `http://127.0.0.1:${port}/design/og.html`,
  ], { timeout: 20000 }, (err, _stdout, stderr) => {
    server.close();
    if (err) {
      console.error(stderr || err.message);
      process.exit(1);
    }
    const buf = fs.readFileSync(out);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    console.log(`Rendered ${path.relative(root, out)} (${width}x${height}, ${(buf.length / 1024).toFixed(1)} KB)`);
  });
});
