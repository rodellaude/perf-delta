/**
 * Perf-Delta Selectable Dark & Low-Glare Light Theme Presets (`dashboard-ui/src/utils/themes.ts`)
 *
 * 3 Dark presets: Cyber Slate, Obsidian Graphite, Midnight Indigo
 * 2 Low-Glare Light presets: Soft Slate, Warm Stone (no pure #FFFFFF glare)
 */

export type DarkThemePresetId = 'cyber-slate' | 'obsidian' | 'midnight-indigo' | 'coastal-dusk';
export type LightThemePresetId = 'soft-slate' | 'warm-stone' | 'sage-olive';
export type ThemePresetId = DarkThemePresetId | LightThemePresetId;

export type ThemeMode = 'dark' | 'light';

export interface ThemePresetMeta {
  id: ThemePresetId;
  label: string;
  shortLabel: string;
  mode: ThemeMode;
  description: string;
  /** [canvas, cardSurface, accent] */
  swatches: [string, string, string];
}

export const THEME_PRESETS: ThemePresetMeta[] = [
  {
    id: 'cyber-slate',
    label: 'Cyber Slate',
    shortLabel: 'Cyber Slate',
    mode: 'dark',
    description: 'Deep navy-slate canvas with crisp cyan highlights',
    swatches: ['#0B0F19', '#111827', '#06B6D4'],
  },
  {
    id: 'obsidian',
    label: 'Obsidian Graphite',
    shortLabel: 'Obsidian',
    mode: 'dark',
    description: 'Neutral charcoal surfaces (Linear / Grafana style)',
    swatches: ['#09090B', '#121216', '#38BDF8'],
  },
  {
    id: 'midnight-indigo',
    label: 'Midnight Indigo',
    shortLabel: 'Midnight',
    mode: 'dark',
    description: 'Deep observatory blue-black with indigo accents',
    swatches: ['#090C18', '#12172B', '#818CF8'],
  },
  {
    id: 'coastal-dusk',
    label: 'Coastal Dusk',
    shortLabel: 'Coastal Dusk',
    mode: 'dark',
    description: 'Deep petrol slate with coastal teal, apricot & terracotta',
    swatches: ['#162730', '#213843', '#74B3A8'],
  },
  {
    id: 'soft-slate',
    label: 'Soft Slate',
    shortLabel: 'Soft Slate',
    mode: 'light',
    description: 'Low-glare cool daylight slate (no pure white)',
    swatches: ['#E6ECF2', '#F1F5F9', '#0E7490'],
  },
  {
    id: 'warm-stone',
    label: 'Warm Stone',
    shortLabel: 'Warm Stone',
    mode: 'light',
    description: 'Low-glare warm paper & charcoal ink',
    swatches: ['#E7E2D9', '#F2EFE9', '#0F766E'],
  },
  {
    id: 'sage-olive',
    label: 'Sage Olive',
    shortLabel: 'Sage Olive',
    mode: 'light',
    description: 'Everforest-inspired low-glare botanical sage',
    swatches: ['#E5E7DC', '#EFEFE6', '#56684A'],
  },
];

export const DARK_THEME_PRESETS = THEME_PRESETS.filter(
  (p): p is ThemePresetMeta & { id: DarkThemePresetId } => p.mode === 'dark'
);
export const LIGHT_THEME_PRESETS = THEME_PRESETS.filter(
  (p): p is ThemePresetMeta & { id: LightThemePresetId } => p.mode === 'light'
);
export const VALID_THEME_PRESET_IDS = new Set<ThemePresetId>(THEME_PRESETS.map((p) => p.id));

export function normalizeDarkThemePreset(raw: unknown): DarkThemePresetId {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'cyber-slate' || s === 'obsidian' || s === 'midnight-indigo' || s === 'coastal-dusk') return s;
  return 'cyber-slate';
}

export function normalizeLightThemePreset(raw: unknown): LightThemePresetId {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'soft-slate' || s === 'warm-stone' || s === 'sage-olive') return s;
  return 'soft-slate';
}

export function normalizeThemePreset(raw: unknown): ThemePresetId {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'light') return 'soft-slate';
  if (s === 'dark') return 'cyber-slate';
  if (VALID_THEME_PRESET_IDS.has(s as ThemePresetId)) return s as ThemePresetId;
  return 'cyber-slate';
}

export function getThemePresetMeta(preset: ThemePresetId): ThemePresetMeta {
  return THEME_PRESETS.find((p) => p.id === preset) || THEME_PRESETS[0];
}

export function getThemeMode(preset: ThemePresetId): ThemeMode {
  return getThemePresetMeta(preset).mode;
}

export function isLightPreset(preset: ThemePresetId): boolean {
  return getThemeMode(preset) === 'light';
}
