(() => {
  'use strict';

  // Saved choice wins over the browser language. English stays the default
  // unless the browser asks for Vietnamese or the visitor picked it.
  const KEY = 'stable-captions-locale';

  const readChoice = () => {
    try {
      const value = localStorage.getItem(KEY);
      return value === 'en' || value === 'vi' ? value : null;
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

  const browserWantsVietnamese = () => browserLanguages().some((tag) => tag.toLowerCase().split('-')[0] === 'vi');

  const pageLocale = () => (/\/vi(?:\/index\.html)?\/?$/.test(location.pathname) ? 'vi' : 'en');

  const preferredLocale = () => readChoice() || (browserWantsVietnamese() ? 'vi' : 'en');

  const englishPath = (pathname) => pathname.replace(/\/vi(?:\/index\.html)?\/?$/, '/') || '/';

  const vietnamesePath = (pathname) => {
    if (/\/vi(?:\/index\.html)?\/?$/.test(pathname)) return pathname.replace(/\/vi(?:\/index\.html)?\/?$/, '/vi/');
    if (pathname.endsWith('/index.html')) return `${pathname.slice(0, -'index.html'.length)}vi/`;
    if (pathname.endsWith('/')) return `${pathname}vi/`;
    return `${pathname}/vi/`;
  };

  // Only the English entry URL follows the preference. A direct /vi/ visit stays Vietnamese.
  if (pageLocale() === 'en' && preferredLocale() === 'vi') {
    location.replace(vietnamesePath(location.pathname) + location.search + location.hash);
    return;
  }

  const bindSwitch = () => {
    document.querySelectorAll('a.lang').forEach((link) => {
      link.addEventListener('click', () => {
        const next = link.getAttribute('hreflang') === 'vi' ? 'vi' : 'en';
        saveChoice(next);
      });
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
    preferredLocale,
    pageLocale,
    englishPath,
    vietnamesePath,
  };
})();
