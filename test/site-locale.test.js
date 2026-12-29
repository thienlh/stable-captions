const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../site/locale.js'), 'utf8');
const english = fs.readFileSync(path.join(__dirname, '../site/index.html'), 'utf8');
const vietnamese = fs.readFileSync(path.join(__dirname, '../site/vi/index.html'), 'utf8');
const viDemo = fs.readFileSync(path.join(__dirname, '../site/vi/demo.js'), 'utf8');
const chinese = fs.readFileSync(path.join(__dirname, '../site/zh/index.html'), 'utf8');
const zhDemo = fs.readFileSync(path.join(__dirname, '../site/zh/demo.js'), 'utf8');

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
      querySelector() { return null; },
      addEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  return { replaced, store, api: sandbox.StableCaptionsLocale, links };
}

test('English stays the default when the browser is not Vietnamese or Chinese', () => {
  const result = runLocale({ languages: ['en-US', 'fr'] });
  assert.equal(result.replaced, null);
  assert.equal(result.api.preferredLocale(), 'en');
});

test('a Vietnamese browser language opens the Vietnamese page from the English URL', () => {
  assert.equal(runLocale({ languages: ['vi-VN', 'en'] }).replaced, '/vi/');
  assert.equal(runLocale({ languages: [], language: 'vi' }).replaced, '/vi/');
  assert.equal(runLocale({ pathname: '/index.html', languages: ['vi'] }).replaced, '/vi/');
});

test('a Chinese browser language opens the Chinese page from the English URL', () => {
  assert.equal(runLocale({ languages: ['zh-CN', 'en'] }).replaced, '/zh/');
  assert.equal(runLocale({ languages: [], language: 'zh-Hans' }).replaced, '/zh/');
  assert.equal(runLocale({ pathname: '/index.html', languages: ['zh'] }).replaced, '/zh/');
});

test('a Vietnamese browser still goes to Vietnamese when Chinese is also listed', () => {
  assert.equal(runLocale({ languages: ['vi-VN', 'zh-CN'] }).replaced, '/vi/');
});

test('the first Vietnamese or Chinese browser language wins', () => {
  assert.equal(runLocale({ languages: ['zh-CN', 'vi-VN'] }).replaced, '/zh/');
  assert.equal(runLocale({ languages: ['en-US', 'zh-CN', 'vi-VN'] }).replaced, '/zh/');
  assert.equal(runLocale({ languages: ['en-US', 'vi-VN', 'zh-CN'] }).replaced, '/vi/');
});

test('a saved manual choice wins over the browser language', () => {
  assert.equal(runLocale({ languages: ['vi-VN'], stored: 'en' }).replaced, null);
  assert.equal(runLocale({ languages: ['en-US'], stored: 'vi' }).replaced, '/vi/');
  assert.equal(runLocale({ languages: ['zh-CN'], stored: 'en' }).replaced, null);
  assert.equal(runLocale({ languages: ['en-US'], stored: 'zh' }).replaced, '/zh/');
  assert.equal(runLocale({ languages: ['zh-CN'], stored: 'vi' }).replaced, '/vi/');
});

test('a direct visit to the Vietnamese or Chinese page is not redirected away', () => {
  assert.equal(runLocale({ pathname: '/vi/', languages: ['en-US'] }).replaced, null);
  assert.equal(runLocale({ pathname: '/vi/', languages: ['vi'], stored: 'en' }).replaced, null);
  assert.equal(runLocale({ pathname: '/zh/', languages: ['en-US'] }).replaced, null);
  assert.equal(runLocale({ pathname: '/zh/', languages: ['zh-CN'], stored: 'en' }).replaced, null);
});

test('each page uses one language dropdown and declares Chinese hreflang', () => {
  const options = [
    '<a class="lang" href="/" hreflang="en" lang="en"',
    '<a class="lang" href="/vi/" hreflang="vi" lang="vi"',
    '<a class="lang" href="/zh/" hreflang="zh-Hans" lang="zh-Hans"',
  ];
  for (const [html, current] of [[english, 'English'], [vietnamese, 'Tiếng Việt'], [chinese, '简体中文']]) {
    assert.match(html, /<details class="lang-switch">/);
    assert.match(html, new RegExp(`<summary aria-label="[^"]*${current}">${current}</summary>`));
    for (const option of options) assert.ok(html.includes(option), option);
    assert.match(html, /aria-current="page"/);
    assert.doesNotMatch(html, /class="langs"/);
  }
  assert.match(english, /<html lang="en">/);
  assert.match(english, /hreflang="zh-Hans" href="https:\/\/stable\.monster\/zh\/"/);
  assert.match(english, /<a class="lang" href="\/" hreflang="en" lang="en" aria-current="page">English<\/a>/);
  assert.match(english, /<script src="locale\.js"><\/script>/);
  assert.match(vietnamese, /<html lang="vi">/);
  assert.match(vietnamese, /hreflang="zh-Hans" href="https:\/\/stable\.monster\/zh\/"/);
  assert.match(vietnamese, /<a class="lang" href="\/vi\/" hreflang="vi" lang="vi" aria-current="page">Tiếng Việt<\/a>/);
  assert.match(vietnamese, /<script src="\.\.\/locale\.js"><\/script>/);
  assert.match(chinese, /<html lang="zh-Hans">/);
  assert.match(chinese, /<link rel="canonical" href="https:\/\/stable\.monster\/zh\/">/);
  assert.match(chinese, /hreflang="zh-Hans" href="https:\/\/stable\.monster\/zh\/"/);
  assert.match(chinese, /<a class="lang" href="\/zh\/" hreflang="zh-Hans" lang="zh-Hans" aria-current="page">简体中文<\/a>/);
  assert.match(chinese, /<script src="\.\.\/locale\.js"><\/script>/);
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

test('Chinese page uses the approved copy, fonts, and hides support', () => {
  assert.match(chinese, /<h1>字幕<span>停住不动。<\/span><\/h1>/);
  assert.match(chinese, /font-style: normal/);
  assert.match(chinese, /LXGWWenKai-Regular\.woff2/);
  assert.match(chinese, /NotoSansSC-Regular\.woff2/);
  assert.match(chinese, /font-family: "LXGW WenKai"/);
  assert.match(chinese, /font-family: "Noto Sans SC"/);
  assert.doesNotMatch(chinese, /fonts\.googleapis\.com|fonts\.gstatic\.com|\.ttf/);
  assert.doesNotMatch(chinese, /class="tip-btn"|ko-fi\.com|BuckMe|支持作者/);
  assert.match(chinese, /添加至 Chrome/);
  assert.match(chinese, /最多六个词，整段出现。/);
  assert.match(zhDemo, /college,/);
  assert.match(zhDemo, /样式：Short/);
  assert.match(zhDemo, /'Frosted'/);
  assert.doesNotMatch(zhDemo, /大学的时候/);
  for (const file of [
    'fonts/LXGWWenKai-Regular.woff2',
    'fonts/NotoSansSC-Regular.woff2',
    'fonts/NotoSansSC-Medium.woff2',
    'fonts/NotoSansSC-SemiBold.woff2',
    'fonts/NotoSansSC-Bold.woff2',
    'fonts/NotoSansSC-ExtraBold.woff2',
    'fonts/LXGWWenKai-OFL.txt',
    'fonts/NotoSansSC-OFL.txt',
  ]) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', file)), file);
  }
});

test('Vietnamese page opens a self-hosted VietQR support popup, English keeps Ko-fi', () => {
  assert.match(english, /<a class="tip-btn" href="https:\/\/ko-fi\.com\/stablecaptions">/);
  assert.doesNotMatch(vietnamese, /ko-fi\.com/i);
  assert.doesNotMatch(viDemo, /ko-fi\.com/i);
  assert.match(vietnamese, /<button class="tip-btn" type="button" aria-haspopup="dialog" aria-controls="support">/);
  assert.match(vietnamese, /<dialog class="support" id="support"/);
  assert.match(vietnamese, /<img class="support-qr" src="support-qr\.svg"/);
  assert.match(vietnamese, /\.support h2 \{[^}]*font-family: "Noticia Text"/);
  for (const text of ['MB Bank', 'LE HUNG THIEN', '99909031994', 'class="support-copy"']) {
    assert.ok(vietnamese.includes(text), text);
  }
  const qr = fs.readFileSync(path.join(__dirname, '../site/vi/support-qr.svg'), 'utf8');
  assert.ok(qr.includes('00020101021138550010A000000727012500069704220111999090319940208QRIBFTTA53037045802VN63048d08'));
});

function runSwitch() {
  const store = new Map();
  const links = ['en', 'vi', 'zh-Hans'].map((hreflang) => {
    const link = {
      hreflang,
      getAttribute(name) { return name === 'hreflang' ? hreflang : null; },
      addEventListener(type, listener) {
        assert.equal(type, 'click');
        this.click = listener;
      },
    };
    return link;
  });
  const summary = { focused: false, focus() { this.focused = true; } };
  const menu = {
    open: true,
    contains(target) { return target === summary || links.includes(target); },
    querySelector(selector) {
      assert.equal(selector, 'summary');
      return summary;
    },
    addEventListener(type, listener) {
      assert.equal(type, 'keydown');
      this.keydown = listener;
    },
  };
  let outsideClick = null;
  const sandbox = {
    navigator: { languages: ['en-US'], language: 'en-US' },
    location: { pathname: '/', search: '', hash: '', replace() {} },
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
      querySelector(selector) {
        assert.equal(selector, 'details.lang-switch');
        return menu;
      },
      addEventListener(type, listener) {
        assert.equal(type, 'click');
        outsideClick = listener;
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  return { store, links, menu, summary, outsideClick: (target) => outsideClick({ target }) };
}

test('choosing a language saves the matching locale, including Chinese', () => {
  const ui = runSwitch();
  ui.links[2].click();
  assert.equal(ui.store.get('stable-captions-locale'), 'zh');
  ui.links[1].click();
  assert.equal(ui.store.get('stable-captions-locale'), 'vi');
  ui.links[0].click();
  assert.equal(ui.store.get('stable-captions-locale'), 'en');
});

test('the language dropdown closes on an outside click or Escape', () => {
  const ui = runSwitch();
  ui.outsideClick(ui.links[0]);
  assert.equal(ui.menu.open, true);
  ui.outsideClick({});
  assert.equal(ui.menu.open, false);

  ui.menu.open = true;
  ui.menu.keydown({ key: 'Enter' });
  assert.equal(ui.menu.open, true);
  ui.menu.keydown({ key: 'Escape' });
  assert.equal(ui.menu.open, false);
  assert.equal(ui.summary.focused, true);
});

test('site-only Chinese and Vietnamese fonts stay out of the extension package', () => {
  const stage = fs.readFileSync(path.join(__dirname, '../scripts/stage-extension.js'), 'utf8');
  const pkg = fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8');
  for (const file of [
    'fonts/NoticiaText-Regular.woff2',
    'fonts/NoticiaText-Italic.woff2',
    'fonts/NoticiaText-LICENSE.txt',
    'fonts/LXGWWenKai-Regular.woff2',
    'fonts/LXGWWenKai-OFL.txt',
    'fonts/NotoSansSC-Regular.woff2',
    'fonts/NotoSansSC-Medium.woff2',
    'fonts/NotoSansSC-SemiBold.woff2',
    'fonts/NotoSansSC-Bold.woff2',
    'fonts/NotoSansSC-ExtraBold.woff2',
    'fonts/NotoSansSC-OFL.txt',
  ]) {
    assert.ok(stage.includes(path.basename(file)), file);
    assert.ok(pkg.includes(file), file);
  }
  assert.match(zhDemo, /`\$\{name\}：\$\{windowText\(state\[key\]\)\}`/);
  assert.match(chinese, /Tim Urban · TED<\/a>。视频默认静音。/);
});
