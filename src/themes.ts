export type ThemeBase = {
  background: string;
  panel: string;
  accent: string;
  text: string;
};

export type ThemePreset = {
  id: string;
  name: string;
  colors: ThemeBase;
};

export const THEME_PRESETS: ThemePreset[] = [
  { id: 'midnight', name: 'Полночь', colors: { background: '#0d141d', panel: '#15202b', accent: '#3386d6', text: '#dce7f1' } },
  { id: 'light', name: 'Светлая', colors: { background: '#f1f4f8', panel: '#ffffff', accent: '#2868cc', text: '#1e2936' } },
  { id: 'ocean', name: 'Океан', colors: { background: '#091b25', panel: '#102d3a', accent: '#20a6bd', text: '#d9f1f1' } },
  { id: 'forest', name: 'Лес', colors: { background: '#101c18', panel: '#192a23', accent: '#48a879', text: '#e0eee6' } },
  { id: 'plum', name: 'Слива', colors: { background: '#1a1424', panel: '#282039', accent: '#a77ce0', text: '#eee6f8' } },
  { id: 'contrast', name: 'Контрастная', colors: { background: '#000000', panel: '#111111', accent: '#00b7ff', text: '#ffffff' } },
];

export type ThemeId = ThemePreset['id'] | 'custom';

export const DEFAULT_CUSTOM_COLORS: ThemeBase = { ...THEME_PRESETS[0].colors };
const STORAGE_KEY = 'algo-view.appearance.v1';

export function loadAppearance(): { themeId: ThemeId; customColors: ThemeBase } {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as { themeId?: string; customColors?: Partial<ThemeBase> } | null;
    const knownTheme = THEME_PRESETS.some((theme) => theme.id === stored?.themeId);
    return {
      themeId: knownTheme || stored?.themeId === 'custom' ? stored!.themeId as ThemeId : 'midnight',
      customColors: {
        background: validHex(stored?.customColors?.background) ? stored!.customColors!.background! : DEFAULT_CUSTOM_COLORS.background,
        panel: validHex(stored?.customColors?.panel) ? stored!.customColors!.panel! : DEFAULT_CUSTOM_COLORS.panel,
        accent: validHex(stored?.customColors?.accent) ? stored!.customColors!.accent! : DEFAULT_CUSTOM_COLORS.accent,
        text: validHex(stored?.customColors?.text) ? stored!.customColors!.text! : DEFAULT_CUSTOM_COLORS.text,
      },
    };
  } catch {
    return { themeId: 'midnight', customColors: { ...DEFAULT_CUSTOM_COLORS } };
  }
}

export function saveAppearance(themeId: ThemeId, customColors: ThemeBase) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ themeId, customColors }));
  } catch {
    // The chosen theme remains active for this session if storage is unavailable.
  }
}

function validHex(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
}

function mix(a: string, b: string, amount: number): string {
  const left = [1, 3, 5].map((index) => parseInt(a.slice(index, index + 2), 16));
  const right = [1, 3, 5].map((index) => parseInt(b.slice(index, index + 2), 16));
  return `#${left.map((channel, index) => Math.round(channel + (right[index] - channel) * amount).toString(16).padStart(2, '0')).join('')}`;
}

export function deriveTheme(base: ThemeBase) {
  return {
    '--theme-bg': base.background,
    '--theme-panel': base.panel,
    '--theme-panel-alt': mix(base.background, base.panel, 0.55),
    '--theme-surface': mix(base.panel, base.text, 0.07),
    '--theme-editor-bg': mix(base.background, base.panel, 0.35),
    '--theme-input-bg': mix(base.background, '#000000', 0.18),
    '--theme-border': mix(base.panel, base.text, 0.16),
    '--theme-border-strong': mix(base.panel, base.text, 0.3),
    '--theme-text': base.text,
    '--theme-muted': mix(base.text, base.background, 0.36),
    '--theme-subtle': mix(base.text, base.background, 0.55),
    '--theme-accent': base.accent,
    '--theme-accent-border': mix(base.accent, base.text, 0.2),
    '--theme-accent-soft': `${base.accent}55`,
  };
}
