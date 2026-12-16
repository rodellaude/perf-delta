/**
 * Single-Row Top Navigation Bar (`dashboard-ui/src/components/TopNavBar.tsx`)
 *
 * Houses Current Run & Baseline Run selectors, Dark/Light theme switcher,
 * 1-click Read-Only `Share` link, pure-TS `HTML` report export, `JSON` export,
 * and Grafana-style `Login` / `Admin Logout`.
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  Database,
  Download,
  FileCode2,
  GitCompare,
  LogIn,
  LogOut,
  Mail,
  Moon,
  Share2,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { PerformanceTestRun } from '../types/performance';
import {
  DarkThemePresetId,
  LightThemePresetId,
  getThemePresetMeta,
} from '../utils/themes';

export const MAX_BASELINES = 4;

interface TopNavBarProps {
  runs: PerformanceTestRun[];
  selectedRun: PerformanceTestRun;
  onSelectRun: (runId: string) => void;
  baselineRunIds: string[];
  onChangeBaselineRunIds: (runIds: string[]) => void;
  onShareLink: () => Promise<boolean> | boolean;
  onExportHtml: () => void;
  onOpenConfluence: () => void;
  onOpenEmail: () => void;
  onExportReport: () => void;
  vaultCount: number;
  theme: 'dark' | 'light';
  darkThemePreset: DarkThemePresetId;
  lightThemePreset: LightThemePresetId;
  onToggleTheme: () => void;
  isAdmin: boolean;
  adminUsername: string | null;
  onOpenLogin: () => void;
  onLogout: () => void;
  onGoHome?: () => void;
  offlineMode?: boolean;
}

function shortRunCode(run: PerformanceTestRun): string {
  const m = run.name.match(/#([^\s]+)$/);
  if (m) return `#${m[1]}`;
  const clean = run.id.replace(/^vault-[a-z0-9_]+-/i, '');
  return `#${clean}`;
}

export const TopNavBar: React.FC<TopNavBarProps> = ({
  runs,
  selectedRun,
  onSelectRun,
  baselineRunIds,
  onChangeBaselineRunIds,
  onShareLink,
  onExportHtml,
  onOpenConfluence,
  onOpenEmail,
  onExportReport,
  vaultCount,
  theme,
  darkThemePreset,
  lightThemePreset,
  onToggleTheme,
  isAdmin,
  adminUsername,
  onOpenLogin,
  onLogout,
  onGoHome,
  offlineMode = false,
}) => {
  const isVaultRun = selectedRun.source === 'duckdb-vault';
  const [copiedShare, setCopiedShare] = useState(false);
  const [baseOpen, setBaseOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({ top: 48, left: 260 });
  const baseBtnRef = useRef<HTMLButtonElement | null>(null);
  const baseMenuRef = useRef<HTMLDivElement | null>(null);
  const targetPresetLabel =
    theme === 'dark'
      ? getThemePresetMeta(lightThemePreset).label
      : getThemePresetMeta(darkThemePreset).label;

  const candidateBaselines = runs.filter(
    (r) =>
      r.id !== selectedRun.id &&
      (vaultCount > 0 ? r.source === 'duckdb-vault' : r.source === 'mock')
  );

  useEffect(() => {
    if (!baseOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (
        baseMenuRef.current &&
        !baseMenuRef.current.contains(t) &&
        baseBtnRef.current &&
        !baseBtnRef.current.contains(t)
      ) {
        setBaseOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBaseOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [baseOpen]);

  const toggleBaseMenu = () => {
    if (!baseOpen && baseBtnRef.current) {
      const rect = baseBtnRef.current.getBoundingClientRect();
      setPopoverPos({ top: rect.bottom + 6, left: Math.max(8, rect.left) });
    }
    setBaseOpen((v) => !v);
  };

  const toggleBaselineId = (id: string) => {
    if (baselineRunIds.includes(id)) {
      onChangeBaselineRunIds(baselineRunIds.filter((x) => x !== id));
    } else if (baselineRunIds.length < MAX_BASELINES) {
      onChangeBaselineRunIds([...baselineRunIds, id]);
    }
  };

  const selectedBaselines = baselineRunIds
    .map((id) => runs.find((r) => r.id === id))
    .filter((r): r is PerformanceTestRun => Boolean(r));

  const baselineTriggerText =
    selectedBaselines.length === 0
      ? 'vs Baseline: None'
      : selectedBaselines.length === 1
      ? `vs ${selectedBaselines[0].name}`
      : `vs ${selectedBaselines.length} Bases (${selectedBaselines.map(shortRunCode).join(', ')})`;

  const handleShareClick = async () => {
    const ok = await onShareLink();
    if (ok) {
      setCopiedShare(true);
      window.setTimeout(() => setCopiedShare(false), 1800);
    }
  };

  return (
    <header className="sticky top-0 z-40 border-b border-[#1F2937] bg-[#0B0F19]/95 backdrop-blur-md">
      <div className="flex flex-nowrap items-center justify-between gap-2 overflow-x-auto px-3 py-1.5 lg:px-4">
        {/* Left: Brand + Current Run + Baseline Run + Environment Badge */}
        <div className="flex flex-nowrap items-center gap-2 shrink-0">
          <div className="pr-2 border-r border-[#1F2937] shrink-0">
            <a
              href={offlineMode ? '#overview' : `?run=${encodeURIComponent(selectedRun.id)}&tab=overview`}
              onClick={(e) => {
                if (onGoHome) {
                  e.preventDefault();
                  onGoHome();
                }
              }}
              aria-label="Perf-Delta — Go to Overview"
              className="group inline-flex items-center gap-1.5 rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#06B6D4]"
            >
              <div className="flex h-6 w-6 items-center justify-center rounded bg-[#06B6D4]/15 border border-[#06B6D4]/30 text-[#06B6D4] transition-colors group-hover:border-[#06B6D4]/60 group-hover:bg-[#06B6D4]/25">
                <Activity className="h-3.5 w-3.5" />
              </div>
              <span className="text-xs font-semibold tracking-wider uppercase text-[#F9FAFB] whitespace-nowrap transition-colors group-hover:text-[#22D3EE]">
                Perf-Delta
              </span>
            </a>
          </div>

          {/* Current Run Selector */}
          <div className="relative shrink-0">
            <select
              aria-label="Select Test Run"
              value={selectedRun.id}
              onChange={(e) => onSelectRun(e.target.value)}
              className="w-[185px] xl:w-[225px] appearance-none truncate rounded border border-[#1F2937] bg-[#111827] py-1 pl-2.5 pr-7 text-[11px] font-medium text-[#F9FAFB] hover:border-[#374151] focus:border-[#06B6D4] focus:outline-none cursor-pointer transition-colors"
            >
              {vaultCount > 0 ? (
                <optgroup label={`Registered Runs (${vaultCount})`}>
                  {runs
                    .filter((r) => r.source === 'duckdb-vault')
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                </optgroup>
              ) : (
                <optgroup label="Built-in Sample Scenarios (Empty Vault Fallback)">
                  {runs
                    .filter((r) => r.source === 'mock')
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                </optgroup>
              )}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[#9CA3AF]" />
          </div>

          {/* Multi-Select Baseline Run Popover (up to 4 baselines) */}
          <div className="relative shrink-0">
            <button
              ref={baseBtnRef}
              type="button"
              onClick={toggleBaseMenu}
              aria-label="Select Baseline Runs"
              aria-expanded={baseOpen}
              title="Select up to 4 baseline runs to compare side-by-side"
              className={`flex w-[185px] xl:w-[235px] items-center justify-between gap-1.5 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                selectedBaselines.length > 0
                  ? 'border-[#06B6D4]/45 bg-[#111827] text-[#F9FAFB] hover:border-[#06B6D4]'
                  : 'border-[#1F2937] bg-[#111827] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <GitCompare className="h-3 w-3 shrink-0 text-[#06B6D4]" />
                <span className="truncate">{baselineTriggerText}</span>
              </span>
              <span className="flex items-center gap-1 shrink-0">
                {selectedBaselines.length > 1 && (
                  <span className="metric-num rounded bg-[#06B6D4]/20 px-1 py-0.2 text-[9.5px] font-semibold text-[#22D3EE]">
                    {selectedBaselines.length}/{MAX_BASELINES}
                  </span>
                )}
                <ChevronDown className="h-3 w-3 text-[#9CA3AF]" />
              </span>
            </button>

            {baseOpen && (
              <div
                ref={baseMenuRef}
                style={{ top: popoverPos.top, left: popoverPos.left }}
                className="fixed z-50 w-80 rounded-lg border border-[#374151] bg-[#111827] shadow-2xl overflow-hidden"
              >
                <div className="flex items-center justify-between border-b border-[#1F2937] bg-[#0B0F19]/80 px-3 py-2">
                  <div>
                    <div className="text-[11px] font-semibold text-[#F9FAFB]">
                      Compare vs Baselines
                    </div>
                    <div className="text-[10px] text-[#9CA3AF]">
                      Select up to {MAX_BASELINES} runs ({selectedBaselines.length}/{MAX_BASELINES} selected)
                    </div>
                  </div>
                  {selectedBaselines.length > 0 && (
                    <button
                      type="button"
                      onClick={() => onChangeBaselineRunIds([])}
                      className="rounded border border-[#1F2937] bg-[#111827] px-2 py-0.5 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#EF4444]/40 hover:text-[#EF4444]"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="max-h-64 overflow-y-auto p-1.5 space-y-1">
                  {candidateBaselines.map((r) => {
                    const checked = baselineRunIds.includes(r.id);
                    const disabled = !checked && baselineRunIds.length >= MAX_BASELINES;
                    return (
                      <label
                        key={r.id}
                        className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors ${
                          checked
                            ? 'border-[#06B6D4]/45 bg-[#06B6D4]/10 text-[#F9FAFB] cursor-pointer'
                            : disabled
                            ? 'border-transparent opacity-45 cursor-not-allowed text-[#9CA3AF]'
                            : 'border-transparent hover:bg-[#1F2937]/60 text-[#D1D5DB] cursor-pointer'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleBaselineId(r.id)}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-[#374151] bg-[#0B0F19] text-[#06B6D4] focus:ring-[#06B6D4]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-[11.5px]">{r.name}</div>
                          <div className="mt-0.5 flex items-center gap-2 metric-num text-[10px] text-[#9CA3AF]">
                            <span>{r.startedAt ? r.startedAt.slice(0, 10) : '—'}</span>
                            <span className="text-[#F59E0B]">
                              P95 {Math.round(r.summary.p95ResponseTimeMs).toLocaleString()} ms
                            </span>
                            <span>{r.summary.errorRatePct.toFixed(2)}% err</span>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                  {candidateBaselines.length === 0 && (
                    <div className="px-3 py-4 text-center text-xs text-[#9CA3AF]">
                      No other runs available to compare.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Environment Badge */}
          <span
            className={`hidden 2xl:inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold tracking-wide uppercase metric-num whitespace-nowrap ${
              isVaultRun
                ? 'border-[#6366F1]/40 bg-[#6366F1]/15 text-[#A5B4FC]'
                : selectedRun.environment === 'STAGING'
                ? 'border-[#F59E0B]/40 bg-[#F59E0B]/15 text-[#FBBF24]'
                : 'border-[#06B6D4]/40 bg-[#06B6D4]/15 text-[#22D3EE]'
            }`}
          >
            {isVaultRun && <Database className="h-3 w-3" />}
            {selectedRun.environment}
          </span>
        </div>

        {/* Right: Single-Row Controls (Theme + Share + HTML + JSON + Admin Login) */}
        <div className="flex flex-nowrap items-center gap-1.5 shrink-0">
          {/* 1-Click Light / Dark Theme Toggle (uses presets configured in Settings → General) */}
          <button
            type="button"
            onClick={onToggleTheme}
            className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB] whitespace-nowrap transition-colors"
            title={
              theme === 'dark'
                ? `Switch to ${targetPresetLabel} (Light)`
                : `Switch to ${targetPresetLabel} (Dark)`
            }
          >
            {theme === 'dark' ? (
              <Sun className="h-3 w-3 text-[#F59E0B]" />
            ) : (
              <Moon className="h-3 w-3 text-[#6366F1]" />
            )}
            <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>

          {offlineMode ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-2 py-1 text-[11px] font-semibold text-[#22D3EE] whitespace-nowrap">
              <FileCode2 className="h-3 w-3" />
              <span>Offline Report</span>
            </span>
          ) : (
            <>
              {/* Copy Read-Only Share Link */}
              <button
                type="button"
                onClick={handleShareClick}
                className={`no-print inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                  copiedShare
                    ? 'border-[#10B981]/50 bg-[#10B981]/15 text-[#34D399]'
                    : 'border-[#1F2937] bg-[#111827] text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]'
                }`}
                title="Copy shareable read-only link for this exact run, baseline, tab, and filter scope"
              >
                {copiedShare ? <Check className="h-3 w-3" /> : <Share2 className="h-3 w-3" />}
                <span>{copiedShare ? 'Copied' : 'Share'}</span>
              </button>

              {/* Export Static HTML Report */}
              <button
                type="button"
                onClick={onExportHtml}
                className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-2.5 py-1 text-[11px] font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 whitespace-nowrap transition-colors"
                title="Download self-contained offline Static HTML report (respects active scope & AI summary)"
              >
                <FileCode2 className="h-3 w-3" />
                <span>HTML</span>
              </button>
            </>
          )}

          {/* Export / Publish to Confluence */}
          <button
            type="button"
            onClick={onOpenConfluence}
            className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] whitespace-nowrap transition-colors"
            title="Publish to Confluence or Copy for Confluence"
          >
            <FileCode2 className="h-3 w-3 text-[#22D3EE]" />
            <span>Confluence</span>
          </button>

          {/* Send / Export Email Report */}
          <button
            type="button"
            onClick={onOpenEmail}
            className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] whitespace-nowrap transition-colors"
            title="Send Email Report (SMTP) or Download .eml Draft for Outlook"
          >
            <Mail className="h-3 w-3 text-[#22D3EE]" />
            <span>Email</span>
          </button>

          {/* Export JSON */}
          <button
            type="button"
            onClick={onExportReport}
            className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB] whitespace-nowrap transition-colors"
            title="Export raw run telemetry as JSON"
          >
            <Download className="h-3 w-3" />
            <span>JSON</span>
          </button>

          {/* Admin Login / Logout */}
          {!offlineMode &&
            (isAdmin ? (
              <button
                type="button"
                onClick={onLogout}
                className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#10B981]/40 bg-[#10B981]/15 px-2 py-1 text-[11px] font-semibold text-[#34D399] hover:bg-[#EF4444]/15 hover:border-[#EF4444]/40 hover:text-[#FCA5A5] whitespace-nowrap transition-colors"
                title={`Signed in as ${adminUsername || 'admin'} — click to sign out to Read-Only mode`}
              >
                <ShieldCheck className="h-3 w-3" />
                <span className="hidden xl:inline">{adminUsername || 'Admin'}</span>
                <LogOut className="h-3 w-3" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenLogin}
                className="no-print inline-flex shrink-0 items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] whitespace-nowrap transition-colors"
                title="Read-Only Viewer Mode — click for Admin Login"
              >
                <LogIn className="h-3 w-3" />
                <span>Login</span>
              </button>
            ))}
        </div>
      </div>
    </header>
  );
};
