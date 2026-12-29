(() => {
  'use strict';

  // Saved choice wins over the browser language. English stays the default
  // unless the browser asks for Vietnamese or Chinese, or the visitor picked one.
  const KEY = 'stable-captions-locale';

  const readChoice = () => {
    try {
      const value = localStorage.getItem(KEY);
      return value === 'en' || value === 'vi' || value === 'zh' ? value : null;
    } catch {
      return null;
    }
  };

  const saveChoice = (locale) => {
    try { localStorage.setItem(KEY, locale); } catch { /* Private mode can block storage. */ }
  };

  const browserLanguages = () => {
    const list = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language];
    return list.filter((tag) => typeof tag === 'string' && tag);
  };

  const languagePrefix = (tag) => tag.toLowerCase().split('-')[0];

  const browserWantsVietnamese = () => browserLanguages().some((tag) => languagePrefix(tag) === 'vi');

  const browserWantsChinese = () => browserLanguages().some((tag) => languagePrefix(tag) === 'zh');

  const pageLocale = () => {
    if (/\/zh(?:\/index\.html)?\/?$/.test(location.pathname)) return 'zh';
    if (/\/vi(?:\/index\.html)?\/?$/.test(location.pathname)) return 'vi';
    return 'en';
  };

  const preferredLocale = () => {
    const saved = readChoice();
    if (saved) return saved;
    // navigator.languages is ordered. The first Vietnamese or Chinese tag wins.
    for (const tag of browserLanguages()) {
      const prefix = languagePrefix(tag);
      if (prefix === 'vi' || prefix === 'zh') return prefix;
    }
    return 'en';
  };

  const stripLocale = (pathname) => {
    let root = pathname.replace(/\/(?:vi|zh)(?:\/index\.html)?\/?$/, '/') || '/';
    if (root.endsWith('/index.html')) root = root.slice(0, -'index.html'.length) || '/';
    return root;
  };

  const englishPath = (pathname) => stripLocale(pathname);

  const localePath = (pathname, locale) => {
    const root = stripLocale(pathname);
    if (locale === 'en') return root;
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return `${prefix}${locale}/`;
  };

  const vietnamesePath = (pathname) => localePath(pathname, 'vi');
  const chinesePath = (pathname) => localePath(pathname, 'zh');

  // Only the English entry URL follows the preference. A direct /vi/ or /zh/ visit stays put.
  if (pageLocale() === 'en') {
    const preferred = preferredLocale();
    if (preferred === 'vi' || preferred === 'zh') {
      location.replace(localePath(location.pathname, preferred) + location.search + location.hash);
      return;
    }
  }

  const localeFromLink = (link) => {
    const tag = (link.getAttribute('hreflang') || '').toLowerCase();
    if (tag === 'vi' || tag.startsWith('vi-')) return 'vi';
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh';
    return 'en';
  };

  const bindSwitch = () => {
    document.querySelectorAll('a.lang').forEach((link) => {
      link.addEventListener('click', () => saveChoice(localeFromLink(link)));
    });
    const menu = document.querySelector('details.lang-switch');
    if (!menu) return;
    document.addEventListener('click', (event) => {
      if (!menu.contains(event.target)) menu.open = false;
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !menu.open) return;
      menu.open = false;
      menu.querySelector('summary').focus();
    });
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindSwitch);
  else bindSwitch();

  // Exposed for the site tests. The page itself only needs the redirect and the switch.
  globalThis.StableCaptionsLocale = {
    KEY,
    readChoice,
    saveChoice,
    browserWantsVietnamese,
    browserWantsChinese,
    preferredLocale,
    pageLocale,
    englishPath,
    vietnamesePath,
    chinesePath,
  };
})();
