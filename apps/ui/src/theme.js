export const DEFAULT_APPEARANCE = {
  theme: 'light',
  language: 'zh-CN',
  fontSize: 14,
  codeFontSize: 13,
  fontFamily: '',
  codeFontFamily: '',
  sendKey: 'enter',
  busyBehavior: 'steer',
  linkTarget: 'browser',
  darkPalette: { preset: 'pure-black', background: 0, foreground: 92, accent: 222 },
  lightPalette: { preset: 'pure-white', background: 0, foreground: 86, accent: 222 }
};

export const DARK_THEME_PRESETS = [
  { id: 'pure-black', label: ['纯黑默认', 'Pure Black'], background: 0, foreground: 92, accent: 222 },
  { id: 'charcoal', label: ['柔炭黑', 'Charcoal'], background: 34, foreground: 88, accent: 220 },
  { id: 'slate', label: ['石墨灰', 'Graphite'], background: 68, foreground: 85, accent: 215 },
  { id: 'warm-dark', label: ['暖暗灰', 'Warm Dark'], background: 44, foreground: 86, accent: 30 }
];

export const LIGHT_THEME_PRESETS = [
  { id: 'pure-white', label: ['极简白', 'Pure White'], background: 0, foreground: 86, accent: 222 },
  { id: 'soft-gray', label: ['柔雾灰', 'Soft Mist'], background: 48, foreground: 84, accent: 220 },
  { id: 'warm-paper', label: ['暖纸白', 'Warm Paper'], background: 68, foreground: 82, accent: 28 }
];

const DEFAULT_UI_FONT = '"Segoe UI", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif';
const DEFAULT_CODE_FONT = 'Consolas, "Cascadia Mono", "Courier New", monospace';

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function formatFontList(raw, fallback) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return fallback;
  const generic = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace']);
  const parts = cleaned.split(',').map(part => part.replace(/["'<>\\]/g, '').trim()).filter(Boolean)
    .map(name => (generic.has(name.toLowerCase()) ? name : `"${name}"`));
  return parts.length ? `${parts.join(', ')}, ${fallback}` : fallback;
}

export function resolveEffectiveMode(theme, prefersDark) {
  if (theme === 'dark') return 'dark';
  if (theme === 'light') return 'light';
  return prefersDark ? 'dark' : 'light';
}

export function computePaletteColors(mode, palette) {
  const p = palette || (mode === 'dark' ? DEFAULT_APPEARANCE.darkPalette : DEFAULT_APPEARANCE.lightPalette);
  const bg = clamp(p.background, 0, 100, 0);
  const fg = clamp(p.foreground, 0, 100, mode === 'dark' ? 92 : 86);
  const hue = clamp(p.accent, 0, 360, 222);

  if (mode === 'dark') {
    const warm = p.preset === 'warm-dark';
    const baseHue = warm ? 30 : 0;
    const baseSat = warm ? 6 : 0;
    const canvasL = (bg / 100) * 14;
    const sidebarL = Math.min(20, canvasL + 4.2);
    const surfaceL = Math.min(23, canvasL + 6.8);
    const surface2L = Math.min(27, canvasL + 10.8);
    const hoverL = Math.min(29, canvasL + 12.2);
    const lineL = Math.min(34, canvasL + 16.5);
    const lineStrongL = Math.min(42, canvasL + 23.5);
    const textL = 74 + (fg / 100) * 26;
    const textSoftL = Math.max(60, textL - 14);
    const mutedL = Math.max(48, textL - 31);

    const hsl = (h, s, l) => `hsl(${Math.round(h)} ${s}% ${l.toFixed(1)}%)`;
    return {
      canvas: hsl(baseHue, baseSat, canvasL),
      sidebar: hsl(baseHue, baseSat, sidebarL),
      surface: hsl(baseHue, baseSat, surfaceL),
      surface2: hsl(baseHue, baseSat, surface2L),
      hover: hsl(baseHue, baseSat, hoverL),
      line: hsl(baseHue, baseSat, lineL),
      lineStrong: hsl(baseHue, baseSat, lineStrongL),
      text: hsl(baseHue, warm ? 6 : 0, textL),
      textSoft: hsl(baseHue, warm ? 5 : 0, textSoftL),
      muted: hsl(baseHue, warm ? 4 : 0, mutedL),
      accent: hsl(hue, 78, 58),
      accentHover: hsl(hue, 80, 50),
      accentSoft: hsl(hue, 44, 17),
      accentSoftText: hsl(hue, 90, 78),
      focus: hsl(hue, 86, 70)
    };
  }

  const warm = p.preset === 'warm-paper';
  const baseHue = warm ? 38 : 0;
  const baseSat = warm ? 24 : 0;
  const canvasL = 100 - (bg / 100) * 7.2;
  const sidebarL = Math.max(88, canvasL - 3.2);
  const surfaceL = Math.min(100, canvasL + 1.8);
  const surface2L = Math.max(86, canvasL - 4.8);
  const hoverL = Math.max(85, canvasL - 6.0);
  const lineL = Math.max(78, canvasL - 11.5);
  const lineStrongL = Math.max(70, canvasL - 17.5);
  const textL = 32 - (fg / 100) * 25;
  const textSoftL = Math.min(48, textL + 15);
  const mutedL = Math.min(56, textL + 30);

  const hsl = (h, s, l) => `hsl(${Math.round(h)} ${s}% ${l.toFixed(1)}%)`;
  return {
    canvas: hsl(baseHue, baseSat, canvasL),
    sidebar: hsl(baseHue, warm ? 22 : 0, sidebarL),
    surface: hsl(baseHue, warm ? 18 : 0, surfaceL),
    surface2: hsl(baseHue, warm ? 18 : 0, surface2L),
    hover: hsl(baseHue, warm ? 16 : 0, hoverL),
    line: hsl(baseHue, warm ? 14 : 0, lineL),
    lineStrong: hsl(baseHue, warm ? 14 : 0, lineStrongL),
    text: hsl(baseHue, warm ? 10 : 0, textL),
    textSoft: hsl(baseHue, warm ? 8 : 0, textSoftL),
    muted: hsl(baseHue, warm ? 6 : 0, mutedL),
    accent: hsl(hue, 72, 50),
    accentHover: hsl(hue, 74, 43),
    accentSoft: hsl(hue, 82, 94),
    accentSoftText: hsl(hue, 72, 37),
    focus: hsl(hue, 74, 58)
  };
}

export function applyAppearanceToDocument(appearance, prefersDark = false) {
  const merged = {
    ...DEFAULT_APPEARANCE,
    ...(appearance || {}),
    darkPalette: { ...DEFAULT_APPEARANCE.darkPalette, ...(appearance?.darkPalette || {}) },
    lightPalette: { ...DEFAULT_APPEARANCE.lightPalette, ...(appearance?.lightPalette || {}) }
  };
  const mode = resolveEffectiveMode(merged.theme, prefersDark);
  const palette = mode === 'dark' ? merged.darkPalette : merged.lightPalette;
  const colors = computePaletteColors(mode, palette);
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.themePreference = merged.theme;
  root.lang = merged.language;
  root.style.colorScheme = mode;
  root.style.setProperty('--canvas', colors.canvas);
  root.style.setProperty('--sidebar', colors.sidebar);
  root.style.setProperty('--surface', colors.surface);
  root.style.setProperty('--surface-2', colors.surface2);
  root.style.setProperty('--hover', colors.hover);
  root.style.setProperty('--line', colors.line);
  root.style.setProperty('--line-strong', colors.lineStrong);
  root.style.setProperty('--text', colors.text);
  root.style.setProperty('--text-soft', colors.textSoft);
  root.style.setProperty('--muted', colors.muted);
  root.style.setProperty('--accent', colors.accent);
  root.style.setProperty('--accent-hover', colors.accentHover);
  root.style.setProperty('--accent-soft', colors.accentSoft);
  root.style.setProperty('--accent-soft-text', colors.accentSoftText);
  root.style.setProperty('--focus', colors.focus);
  root.style.setProperty('--font-size', `${clamp(merged.fontSize, 12, 20, 14)}px`);
  root.style.setProperty('--code-font-size', `${clamp(merged.codeFontSize, 10, 16, 13)}px`);
  root.style.setProperty('--font-family', formatFontList(merged.fontFamily, DEFAULT_UI_FONT));
  root.style.setProperty('--code-font-family', formatFontList(merged.codeFontFamily, DEFAULT_CODE_FONT));
  return { mode, colors };
}
