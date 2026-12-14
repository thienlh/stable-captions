(() => {
  'use strict';

  /**
   * The settings vocabulary shared by the popup and settings-bridge.js:
   * keys, defaults, allowed values and the labels people see.
   * Single responsibility: data only, no storage or DOM.
   */
  const STYLES = ['frosted', 'tiktok', 'boring', 'shodo']; // "tiktok" is the internal key of the style shown as "Short"
  const STYLE_LABELS = { frosted: 'Frosted', tiktok: 'Short', boring: 'Boring', shodo: 'Shodō' };
  const STYLE_TAGS = { frosted: 'calm', tiktok: 'fun', boring: 'for accessibility', shodo: 'brush' };

  const SIZES = ['tiny', 'xsmall', 'small', 'medium', 'large', 'xlarge', 'xxlarge'];
  const SIZE_LABELS = {
    tiny: 'Tiny', xsmall: 'Extra small', small: 'Small', medium: 'Medium',
    large: 'Large', xlarge: 'Extra large', xxlarge: 'XXL',
  };
  // Fraction of the player height; mirrored by html[data-ytsc-size] rules in styles.css.
  // Size ladder 2: three steps below ladder 1 (Medium is the old Tiny), which ran
  // too big on large screens.
  const SIZE_VALUES = {
    tiny: 0.02, xsmall: 0.023, small: 0.026, medium: 0.03, large: 0.036, xlarge: 0.042, xxlarge: 0.048,
  };
  const SIZE_LADDER = 2;
  // A size saved on ladder 1 → the ladder 2 step that looks the same (the old Large
  // and up have no match; they get the largest step).
  const LADDER_1_SIZES = {
    tiny: 'medium', xsmall: 'large', small: 'xlarge', medium: 'xxlarge', large: 'xxlarge', xlarge: 'xxlarge', xxlarge: 'xxlarge',
  };
  /**
   * The storage patch that moves a saved size onto the current ladder, or null when
   * it is already there. Takes the raw stored values (not merged with DEFAULTS).
   */
  const sizeMigration = ({ size, sizeLadder } = {}) => {
    if (sizeLadder === SIZE_LADDER) return null;
    const patch = { sizeLadder: SIZE_LADDER };
    if (Object.hasOwn(LADDER_1_SIZES, size)) patch.size = LADDER_1_SIZES[size];
    return patch;
  };

  // Window (background) levels are per style: the frosted panel, a box behind Short text,
  // or Boring's black box (YouTube's levels, minus none: it is there for legibility).
  const WINDOWS = {
    frosted: { key: 'frostedWindow', levels: ['clear', 'light', 'medium', 'dark', 'solid'], label: 'Frosted panel' },
    tiktok: { key: 'tiktokWindow', levels: ['off', '25', '50', '75', '100'], label: 'Background' },
    boring: { key: 'boringWindow', levels: ['25', '50', '75', '100'], label: 'Background' },
    shodo: { key: 'shodoWindow', levels: ['bare', 'slash', 'washi'], label: 'Paper' },
  };
  const WINDOW_LABELS = {
    lens: 'Glass lens', clear: 'Clear', light: 'Light', medium: 'Medium', dark: 'Dark', solid: 'Solid', off: 'Off',
    bare: 'Bare', slash: 'Slash', washi: 'Washi',
  };
  const windowLabel = (level) => WINDOW_LABELS[level] || `${level}%`;
  // The popup's level picker has one narrow slot per level.
  const windowShortLabel = (level) => (level === 'lens' ? 'Lens' : windowLabel(level));

  // Glass lens: a Frosted panel below Clear, drawn as refracting liquid glass. Only a build
  // whose manifest loads the glass script (Safari's, see scripts/build-safari.js) offers it;
  // elsewhere a saved 'lens' shows as Clear (styles.css).
  const LENS_SCRIPT = 'src/content/liquid-glass.js';
  const hasLens = (manifest) => Boolean(manifest?.content_scripts?.some((script) => script.js?.includes(LENS_SCRIPT)));
  /** The window levels to offer for a style, the glass lens first when this build has it. */
  const windowLevels = (style, lens = false) => {
    const { levels } = WINDOWS[style] || WINDOWS.frosted;
    return lens && (style === 'frosted' || !WINDOWS[style]) ? ['lens', ...levels] : levels;
  };

  // highlight: mark the word being spoken; off shows each caption plainly. Boring keeps
  // its own, off by default, so it starts out as plain as YouTube's captions.
  const highlightSetting = (style) => (style === 'boring' ? 'boringHighlight' : 'highlight');

  // Colour of Short's highlighted word: starts out Vice City pink and can switch to yellow.
  const TIKTOK_COLORS = ['pink', 'yellow'];
  const TIKTOK_COLOR_LABELS = { pink: 'Pink', yellow: 'Yellow' };

  // Shodō's highlight emphasis (ink bloom vs traditional bouten sesame dots) and
  // writing direction (vertical right-margin for CJK tracks, or horizontal).
  const SHODO_HIGHLIGHTS = ['ink', 'bouten'];
  const SHODO_HIGHLIGHT_LABELS = { ink: 'Ink bloom', bouten: 'Bouten dots' };
  const SHODO_DIRECTIONS = ['horizontal', 'vertical'];
  const SHODO_DIRECTION_LABELS = { horizontal: 'Horizontal', vertical: 'Vertical' };

  // The festive theme dresses the popup (snow and fairy lights on the TV, snow in the
  // backdrop, a "ho ho!" sticker) and the Frosted and Short captions (leaving Boring
  // alone). One setting, on by default, active from 1 December to 1 January (local time).
  const isFestiveSeason = (date = new Date()) =>
    date.getMonth() === 11 || (date.getMonth() === 0 && date.getDate() === 1);
  const festiveActive = (festive, date) => festive !== false && isFestiveSeason(date);

  // Clean verbatim hides fillers and false starts. Its stricter level, cleanStrict, also
  // hides YouTube's sound tags ("[Applause]", "[Music]"…); it does nothing while clean is off.
  // enabled: the popup's master switch. Off leaves YouTube's own captions alone
  // everywhere and dims the toolbar icon (background.js).
  const DEFAULTS = {
    enabled: true,
    style: 'frosted', size: 'medium', clean: true, cleanStrict: false, highlight: true, boringHighlight: false,
    frostedWindow: 'medium', tiktokWindow: 'off', boringWindow: '75', shodoWindow: 'bare',
    tiktokColor: 'pink', shodoHighlight: 'ink', shodoDirection: 'vertical', festive: true,
  };

  const Settings = {
    STYLES, STYLE_LABELS, STYLE_TAGS, SIZES, SIZE_LABELS, SIZE_VALUES, WINDOWS, WINDOW_LABELS, DEFAULTS, windowLabel,
    LENS_SCRIPT, hasLens, windowLevels, windowShortLabel,
    sizeMigration, highlightSetting, TIKTOK_COLORS, TIKTOK_COLOR_LABELS,
    SHODO_HIGHLIGHTS, SHODO_HIGHLIGHT_LABELS, SHODO_DIRECTIONS, SHODO_DIRECTION_LABELS,
    isFestiveSeason, festiveActive,
  };

  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, { Settings });
  if (typeof module !== 'undefined' && module.exports) module.exports = { Settings };
})();
