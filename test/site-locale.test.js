const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../site/locale.js'), 'utf8');
const english = fs.readFileSync(path.join(__dirname, '../site/index.html'), 'utf8');
const vietnamese = fs.readFileSync(path.join(__dirname, '../site/vi/index.html'), 'utf8');
const viDemo = fs.readFileSync(path.join(__dirname, '../site/vi/demo.js'), 'utf8');

function runLocale({ pathname = '/', languages = ['en-US'], language = 'en-US', stored = null } = {}) {
  const store = new Map();
  if (stored) store.set('stable-captions-locale', stored);
  let replaced = null;
  const links = [];
  const sandbox = {
    navigator: { languages, language },
    location: {
      pathname,
      search: '',
      hash: '',
      replace(url) { replaced = url; },
    },
    localStorage: {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
    },
    document: {
      readyState: 'complete',
      querySelectorAll(selector) {
        assert.equal(selector, 'a.lang');
        return links;
      },
      addEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  return { replaced, store, api: sandbox.StableCaptionsLocale, links };
}

test('English stays the default when the browser is not Vietnamese', () => {
  const result = runLocale({ languages: ['en-US', 'fr'] });
  assert.equal(result.replaced, null);
  assert.equal(result.api.preferredLocale(), 'en');
});

test('a Vietnamese browser language opens the Vietnamese page from the English URL', () => {
  assert.equal(runLocale({ languages: ['vi-VN', 'en'] }).replaced, '/vi/');
  assert.equal(runLocale({ languages: [], language: 'vi' }).replaced, '/vi/');
  assert.equal(runLocale({ pathname: '/index.html', languages: ['vi'] }).replaced, '/vi/');
});

test('a saved manual choice wins over the browser language', () => {
  assert.equal(runLocale({ languages: ['vi-VN'], stored: 'en' }).replaced, null);
  assert.equal(runLocale({ languages: ['en-US'], stored: 'vi' }).replaced, '/vi/');
});

test('a direct visit to the Vietnamese page is not redirected away', () => {
  assert.equal(runLocale({ pathname: '/vi/', languages: ['en-US'] }).replaced, null);
  assert.equal(runLocale({ pathname: '/vi/', languages: ['vi'], stored: 'en' }).replaced, null);
});

test('English page links to Vietnamese, and Vietnamese page links back to English', () => {
  assert.match(english, /<html lang="en">/);
  assert.match(english, /<a class="lang" href="\/vi\/" hreflang="vi" lang="vi">Tiếng Việt<\/a>/);
  assert.match(english, /<script src="locale\.js"><\/script>/);
  assert.match(vietnamese, /<html lang="vi">/);
  assert.match(vietnamese, /<a class="lang" href="\/" hreflang="en" lang="en">English<\/a>/);
  assert.match(vietnamese, /<script src="\.\.\/locale\.js"><\/script>/);
  assert.match(vietnamese, /Ủng hộ tác giả/);
  assert.doesNotMatch(vietnamese, /BuckMe<\/a>/);
  assert.match(vietnamese, /<h1>Phụ đề<em>đứng yên\.<\/em><\/h1>/);
  assert.match(vietnamese, /NoticiaText-Regular\.woff2/);
  assert.match(vietnamese, /NoticiaText-Italic\.woff2/);
  assert.doesNotMatch(vietnamese, /fonts\.googleapis\.com|fonts\.gstatic\.com|\.ttf/);
  assert.match(viDemo, /college,/);
  assert.match(viDemo, /Kiểu: Short/);
  assert.match(viDemo, /'Frosted'/);
  assert.doesNotMatch(viDemo, /Hồi đại học/);
});
