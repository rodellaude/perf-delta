/**
 * Admin-Only Workspace Settings (`dashboard-ui/src/components/SettingsView.tsx`)
 *
 * Live YAML-backed configuration workbench (`GET/PUT /api/settings`) organized into 5 sub-tabs:
 *  1. SLA Thresholds (`SLA/performance-sla.yaml` + per-transaction prefix overrides)
 *  2. AI Executive Summary (explicit Gemini vs Planit Amplify selector, masked secrets, Test Connection)
 *  3. Label Exclusions (`config.yaml` `label_exclusions` + hardcoded exclusion notice)
 *  4. Manage Runs (Drag-and-Drop CSV / Server Folder registration + typed-confirmation Run Deletion)
 *  5. General & Paths (project metadata, IANA timezone, file paths, Admin password rotation)
 */
import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FilterX,
  FolderCog,
  KeyRound,
  Loader2,
  Plug,
  Plus,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { PerformanceTestRun } from '../types/performance';
import { DataSourcesSettingsPanel, SourcesSettings } from './DataSourcesSettingsPanel';

interface RtOverride {
  label: string;
  threshold: number;
}

interface SettingsPayload {
  general: {
    project: string;
    version: string;
    reportTheme: 'cyber-slate' | 'obsidian' | 'midnight-indigo' | 'coastal-dusk' | 'soft-slate' | 'warm-stone' | 'sage-olive' | 'light';
    darkTheme: 'cyber-slate' | 'obsidian' | 'midnight-indigo' | 'coastal-dusk';
    lightTheme: 'soft-slate' | 'warm-stone' | 'sage-olive';
    sourceTimezone: string;
    displayTimezone: string;
    showTimezoneAbbr: boolean;
    databasePath: string;
    slaFilePath: string;
    outputDir: string;
  };
  ai: {
    provider: 'gemini' | 'amplify';
    aiUrl: string;
    aiModelId: string;
    providers?: {
      gemini: { url: string; modelId: string };
      amplify: { url: string; modelId: string };
    };
    aiPromptTemplate: string;
    hasGeminiKey: boolean;
    geminiKeyMasked: string;
    hasGeminiEnvVar: boolean;
    hasAmplifyToken: boolean;
    amplifyTokenMasked: string;
  };
  exclusions: {
    inclusions?: string[];
    labels: string[];
    hardcoded: string[];
  };
  sources?: SourcesSettings;
  sla: {
    showOverallStatus: boolean;
    responseTime: {
      enabled: boolean;
      metric: 'p95' | 'p90';
      defaultThreshold: number;
      tolerancePct: number;
      overrides: RtOverride[];
    };
    rules: {
      errorRate: { enabled: boolean; threshold: number };
      throughput: { enabled: boolean; threshold: number };
      totalUsers: { enabled: boolean; threshold: number };
    };
  };
}

interface SettingsViewProps {
  vaultRuns: PerformanceTestRun[];
  onSettingsSaved: (updatedThemes?: { darkTheme?: string; lightTheme?: string }) => Promise<void> | void;
  onOpenRegisterView?: () => void;
}

type SettingsSubTab = 'sla' | 'ai' | 'sources' | 'exclusions' | 'runs' | 'general';

const COMMON_TIMEZONES = [
  'Pacific/Auckland',
  'Australia/Sydney',
  'Australia/Melbourne',
  'UTC',
  'Asia/Manila',
  'Asia/Singapore',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
];

const GEMINI_DEFAULT_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const AMPLIFY_DEFAULT_URL = 'https://amplify.planittesting.com/external/api/completion';

export const SettingsView: React.FC<SettingsViewProps> = ({
  vaultRuns,
  onSettingsSaved,
  onOpenRegisterView,
}) => {
  const [subTab, setSubTab] = useState<SettingsSubTab>('sla');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedBanner, setSavedBanner] = useState<string | null>(null);

  const [initial, setInitial] = useState<SettingsPayload | null>(null);
  const [draft, setDraft] = useState<SettingsPayload | null>(null);

  // Ephemeral secret inputs (never pre-populated from server)
  const [newGeminiKey, setNewGeminiKey] = useState('');
  const [clearGeminiKey, setClearGeminiKey] = useState(false);
  const [newAmplifyToken, setNewAmplifyToken] = useState('');
  const [clearAmplifyToken, setClearAmplifyToken] = useState(false);

  // Test AI state
  const [testingAi, setTestingAi] = useState(false);
  const [testAiResult, setTestAiResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);

  // New inclusion / exclusion / override inputs
  const [newInclusion, setNewInclusion] = useState('');
  const [newExclusion, setNewExclusion] = useState('');
  const [newOvLabel, setNewOvLabel] = useState('');
  const [newOvThreshold, setNewOvThreshold] = useState('2000');
  const [showPromptEditor, setShowPromptEditor] = useState(false);

  // Register new run state (Upload CSVs or Server Folder Path)
  const [regMode, setRegMode] = useState<'upload' | 'folder'>('upload');
  const [regTool, setRegTool] = useState<string>('auto');
  const [regFiles, setRegFiles] = useState<File[]>([]);
  const [regFolder, setRegFolder] = useState('');
  const [regProject, setRegProject] = useState('');
  const [regTest, setRegTest] = useState('');
  const [regApp, setRegApp] = useState('');
  const [regRunId, setRegRunId] = useState('');
  const [registering, setRegistering] = useState(false);
  const [regStatus, setRegStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const regNeedsManualMeta =
    regMode === 'upload' &&
    regFiles.some((f) => f.name.replace(/\.(csv|jtl|tsv|log)$/i, '').split('_').length < 4);

  const handleRegisterRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegStatus(null);
    setRegistering(true);
    try {
      let res: Response;
      const sendMeta = regNeedsManualMeta || Boolean(regTest.trim() || regApp.trim() || regRunId.trim());
      if (regMode === 'upload') {
        if (regFiles.length === 0) {
          setRegStatus({ ok: false, text: 'Select at least one result file (.csv, .jtl, .tsv, .log) to upload.' });
          setRegistering(false);
          return;
        }
        const fd = new FormData();
        fd.append('toolType', regTool);
        if (sendMeta) {
          if (regProject.trim()) fd.append('projectName', regProject.trim());
          if (regTest.trim()) fd.append('testName', regTest.trim());
          if (regApp.trim()) fd.append('appName', regApp.trim());
          if (regRunId.trim()) fd.append('runId', regRunId.trim());
        }
        for (const f of regFiles) fd.append('files', f);
        res = await fetch('/api/runs/register', { method: 'POST', body: fd });
      } else {
        if (!regFolder.trim()) {
          setRegStatus({ ok: false, text: 'Enter a valid folder or file path on the server.' });
          setRegistering(false);
          return;
        }
        res = await fetch('/api/runs/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderPath: regFolder.trim(),
            toolType: regTool,
            projectName: sendMeta ? regProject.trim() || undefined : undefined,
            testName: sendMeta ? regTest.trim() || undefined : undefined,
            appName: sendMeta ? regApp.trim() || undefined : undefined,
            runId: sendMeta ? regRunId.trim() || undefined : undefined,
          }),
        });
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setRegStatus({ ok: false, text: data.error || `HTTP ${res.status}` });
      } else {
        setRegFiles([]);
        setRegFolder('');
        setRegProject('');
        setRegTest('');
        setRegApp('');
        setRegRunId('');
        await onSettingsSaved({
        darkTheme: data.settings?.general?.darkTheme,
        lightTheme: data.settings?.general?.lightTheme,
      });
        setRegStatus({
          ok: true,
          text: `Registered #${data.runId} (${data.projectName} - ${data.testName}): ${Number(data.totalSamples).toLocaleString()} samples, Peak ${data.peakVUs} VUs, P95 ${data.p95Rt} ms in ${(data.elapsedMs / 1000).toFixed(2)}s.`,
        });
      }
    } catch (err) {
      setRegStatus({
        ok: false,
        text: err instanceof Error ? err.message : 'Network error registering run.',
      });
    } finally {
      setRegistering(false);
    }
  };

  // Delete run modal state
  const [deleteTarget, setDeleteTarget] = useState<PerformanceTestRun | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deletingRun, setDeletingRun] = useState(false);

  const handleConfirmDeleteRun = async () => {
    if (!deleteTarget) return;
    const rawId = deleteTarget.id.replace(/^vault-[a-z0-9_]+-/i, '');
    if (deleteConfirmText.trim() !== rawId) return;
    setDeletingRun(true);
    setError(null);
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(deleteTarget.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setDeleteTarget(null);
      setDeleteConfirmText('');
      await onSettingsSaved({
        darkTheme: data.settings?.general?.darkTheme,
        lightTheme: data.settings?.general?.lightTheme,
      });
      setSavedBanner(`Deleted run #${rawId} from Performance_Vault.db.`);
      window.setTimeout(() => setSavedBanner(null), 4000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete run.');
    } finally {
      setDeletingRun(false);
    }
  };

  // Admin password rotation state
  const [curPw, setCurPw] = useState('');
  const [nextPw, setNextPw] = useState('');
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [updatingPw, setUpdatingPw] = useState(false);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwMsg(null);
    setUpdatingPw(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: curPw, newPassword: nextPw }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setPwMsg({ ok: false, text: data.error || 'Could not update password.' });
      } else {
        setCurPw('');
        setNextPw('');
        setPwMsg({ ok: true, text: 'Admin password updated in secrets.yaml.' });
      }
    } catch {
      setPwMsg({ ok: false, text: 'Network error updating password.' });
    } finally {
      setUpdatingPw(false);
    }
  };

  const loadSettings = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/settings');
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setInitial(data.settings);
      setDraft(structuredClone(data.settings));
      setNewGeminiKey('');
      setClearGeminiKey(false);
      setNewAmplifyToken('');
      setClearAmplifyToken(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Could not load settings from live API (${err.message}). Make sure dashboard-api is running.`
          : 'Could not load settings.'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSettings();
  }, []);

  const isDirty =
    Boolean(draft && initial) &&
    (JSON.stringify(draft) !== JSON.stringify(initial) ||
      newGeminiKey.trim().length > 0 ||
      clearGeminiKey ||
      newAmplifyToken.trim().length > 0 ||
      clearAmplifyToken);

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    setSavedBanner(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          general: draft.general,
          ai: draft.ai,
          exclusions: draft.exclusions,
          sources: draft.sources,
          sla: draft.sla,
          secrets: {
            geminiApiKey: newGeminiKey.trim() || undefined,
            clearGeminiKey,
            amplifyToken: newAmplifyToken.trim() || undefined,
            clearAmplifyToken,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setInitial(data.settings);
      setDraft(structuredClone(data.settings));
      setNewGeminiKey('');
      setClearGeminiKey(false);
      setNewAmplifyToken('');
      setClearAmplifyToken(false);
      await onSettingsSaved({
        darkTheme: data.settings?.general?.darkTheme,
        lightTheme: data.settings?.general?.lightTheme,
      });
      setSavedBanner('Settings saved to YAML & live metrics refreshed.');
      window.setTimeout(() => setSavedBanner(null), 4000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    if (!initial) return;
    setDraft(structuredClone(initial));
    setNewGeminiKey('');
    setClearGeminiKey(false);
    setNewAmplifyToken('');
    setClearAmplifyToken(false);
    setTestAiResult(null);
  };

  const handleTestAi = async () => {
    if (!draft) return;
    setTestingAi(true);
    setTestAiResult(null);
    try {
      const res = await fetch('/api/settings/test-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: draft.ai.provider,
          aiUrl: draft.ai.aiUrl,
          aiModelId: draft.ai.aiModelId,
          geminiApiKey: newGeminiKey.trim() || undefined,
          amplifyToken: newAmplifyToken.trim() || undefined,
        }),
      });
      const data = await res.json();
      setTestAiResult({
        ok: Boolean(data.ok),
        message: data.message || (data.ok ? 'Connection succeeded.' : 'Connection failed.'),
        latencyMs: data.latencyMs,
      });
    } catch (err) {
      setTestAiResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Network error during AI test.',
      });
    } finally {
      setTestingAi(false);
    }
  };

  const handleAddOverride = () => {
    if (!draft || !newOvLabel.trim()) return;
    const ms = Number(newOvThreshold);
    if (!Number.isFinite(ms) || ms <= 0) return;
    setDraft({
      ...draft,
      sla: {
        ...draft.sla,
        responseTime: {
          ...draft.sla.responseTime,
          overrides: [
            ...draft.sla.responseTime.overrides,
            { label: newOvLabel.trim(), threshold: Math.round(ms) },
          ],
        },
      },
    });
    setNewOvLabel('');
    setNewOvThreshold('2000');
  };

  const handleAddInclusion = () => {
    if (!draft || !newInclusion.trim()) return;
    const val = newInclusion.trim();
    const cur = draft.exclusions.inclusions || [];
    if (cur.includes(val)) {
      setNewInclusion('');
      return;
    }
    setDraft({
      ...draft,
      exclusions: {
        ...draft.exclusions,
        inclusions: [...cur, val],
      },
    });
    setNewInclusion('');
  };

  const handleAddExclusion = () => {
    if (!draft || !newExclusion.trim()) return;
    const val = newExclusion.trim();
    if (draft.exclusions.labels.includes(val)) {
      setNewExclusion('');
      return;
    }
    setDraft({
      ...draft,
      exclusions: {
        ...draft.exclusions,
        labels: [...draft.exclusions.labels, val],
      },
    });
    setNewExclusion('');
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-lg border border-[#1F2937] bg-[#111827] py-16 text-xs text-[#9CA3AF]">
        <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
        Loading configuration from YAML...
      </div>
    );
  }

  if (!draft) {
    return (
      <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-4 text-xs text-[#FCA5A5]">
        {error || 'Unable to load settings.'}
      </div>
    );
  }

  const tabs: { id: SettingsSubTab; label: string; icon: React.ReactNode }[] = [
    { id: 'sla', label: 'SLA Thresholds', icon: <ShieldCheck className="h-3.5 w-3.5" /> },
    { id: 'ai', label: 'AI Executive Summary', icon: <Sparkles className="h-3.5 w-3.5" /> },
    { id: 'sources', label: 'Data Sources', icon: <Plug className="h-3.5 w-3.5" /> },
    { id: 'exclusions', label: 'Label Filters', icon: <FilterX className="h-3.5 w-3.5" /> },
    { id: 'runs', label: `Manage Runs (${vaultRuns.length})`, icon: <Database className="h-3.5 w-3.5" /> },
    { id: 'general', label: 'General & Paths', icon: <FolderCog className="h-3.5 w-3.5" /> },
  ];

  return (
    <div className="space-y-4 pb-20">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#1F2937] bg-[#111827] px-4 py-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[#F9FAFB]">
            <SlidersHorizontal className="h-4 w-4 text-[#06B6D4]" />
            Workspace Settings
          </h2>
          <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
            Changes write directly to <code className="text-[#22D3EE]">config.yaml</code>,{' '}
            <code className="text-[#22D3EE]">SLA/performance-sla.yaml</code>, and{' '}
            <code className="text-[#22D3EE]">secrets.yaml</code> and apply live immediately.
          </p>
        </div>

        {/* Sub-tab pills */}
        <div className="flex flex-wrap items-center gap-1 rounded-md border border-[#1F2937] bg-[#0B0F19] p-1">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
                subTab === t.id
                  ? 'bg-[#06B6D4]/15 text-[#22D3EE] border border-[#06B6D4]/35'
                  : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-md border border-[#EF4444]/40 bg-[#EF4444]/10 px-3.5 py-2 text-xs text-[#FCA5A5]">
          <AlertTriangle className="h-4 w-4 shrink-0 text-[#EF4444]" />
          {error}
        </div>
      )}

      {savedBanner && (
        <div className="flex items-center gap-2 rounded-md border border-[#10B981]/40 bg-[#10B981]/10 px-3.5 py-2 text-xs text-[#34D399]">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[#10B981]" />
          {savedBanner}
        </div>
      )}

      {/* TAB: DATA SOURCES */}
      {subTab === 'sources' && draft.sources && (
        <DataSourcesSettingsPanel
          sources={draft.sources}
          onChange={(next) => setDraft({ ...draft, sources: next })}
        />
      )}

      {/* TAB 1: SLA THRESHOLDS */}
      {subTab === 'sla' && (
        <div className="space-y-4">
          {/* Governance Toggle */}
          <div className="flex items-center justify-between rounded-lg border border-[#1F2937] bg-[#111827] px-4 py-3">
            <div>
              <div className="text-xs font-semibold text-[#F9FAFB]">
                Show Overall Status Verdict (PASS / FAIL)
              </div>
              <div className="text-[11px] text-[#9CA3AF]">
                Disable for informational reports that hide overall Pass/Fail banners and red fail badges.
              </div>
            </div>
            <label className="relative inline-flex cursor-pointer items-center">
              <input
                type="checkbox"
                checked={draft.sla.showOverallStatus}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    sla: { ...draft.sla, showOverallStatus: e.target.checked },
                  })
                }
                className="peer sr-only"
              />
              <div className="h-5 w-9 rounded-full bg-[#1F2937] peer-checked:bg-[#06B6D4] after:absolute after:left-[2px] after:top-[2px] after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-all peer-checked:after:translate-x-4" />
            </label>
          </div>

          {/* Response Time SLA */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
            <div className="flex items-center justify-between border-b border-[#1F2937] pb-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  Response Time SLA (Per Transaction)
                </h3>
                <p className="text-[11px] text-[#9CA3AF]">
                  Evaluates every transaction against the default threshold or its longest-prefix override.
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#9CA3AF]">
                <span>{draft.sla.responseTime.enabled ? 'Enabled' : 'Disabled'}</span>
                <input
                  type="checkbox"
                  checked={draft.sla.responseTime.enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        responseTime: { ...draft.sla.responseTime, enabled: e.target.checked },
                      },
                    })
                  }
                  className="h-4 w-4 accent-[#06B6D4]"
                />
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Percentile Metric
                </label>
                <select
                  value={draft.sla.responseTime.metric}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        responseTime: {
                          ...draft.sla.responseTime,
                          metric: e.target.value === 'p90' ? 'p90' : 'p95',
                        },
                      },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="p95">P95 (95th Percentile)</option>
                  <option value="p90">P90 (90th Percentile)</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Default Threshold (ms)
                </label>
                <input
                  type="number"
                  min={1}
                  step={100}
                  value={draft.sla.responseTime.defaultThreshold}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        responseTime: {
                          ...draft.sla.responseTime,
                          defaultThreshold: Number(e.target.value) || 0,
                        },
                      },
                    })
                  }
                  className="metric-num w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Tolerance Band (%)
                </label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  value={draft.sla.responseTime.tolerancePct}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        responseTime: {
                          ...draft.sla.responseTime,
                          tolerancePct: Number(e.target.value) || 0,
                        },
                      },
                    })
                  }
                  className="metric-num w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            </div>

            {/* Prefix Overrides Table */}
            <div className="space-y-2 pt-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Per-Transaction Prefix Overrides ({draft.sla.responseTime.overrides.length})
              </div>
              <div className="overflow-x-auto rounded-md border border-[#1F2937]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#0B0F19] text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                    <tr>
                      <th className="px-3 py-2">Transaction Label Prefix</th>
                      <th className="px-3 py-2 w-40">Threshold (ms)</th>
                      <th className="px-3 py-2 w-14 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]">
                    {draft.sla.responseTime.overrides.map((ov, idx) => (
                      <tr key={`${ov.label}-${idx}`} className="bg-[#111827]">
                        <td className="px-3 py-1.5">
                          <input
                            type="text"
                            value={ov.label}
                            onChange={(e) => {
                              const next = [...draft.sla.responseTime.overrides];
                              next[idx] = { ...next[idx], label: e.target.value };
                              setDraft({
                                ...draft,
                                sla: {
                                  ...draft.sla,
                                  responseTime: { ...draft.sla.responseTime, overrides: next },
                                },
                              });
                            }}
                            className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                          />
                        </td>
                        <td className="px-3 py-1.5">
                          <input
                            type="number"
                            min={1}
                            value={ov.threshold}
                            onChange={(e) => {
                              const next = [...draft.sla.responseTime.overrides];
                              next[idx] = { ...next[idx], threshold: Number(e.target.value) || 0 };
                              setDraft({
                                ...draft,
                                sla: {
                                  ...draft.sla,
                                  responseTime: { ...draft.sla.responseTime, overrides: next },
                                },
                              });
                            }}
                            className="metric-num w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                          />
                        </td>
                        <td className="px-3 py-1.5 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              const next = draft.sla.responseTime.overrides.filter((_, i) => i !== idx);
                              setDraft({
                                ...draft,
                                sla: {
                                  ...draft.sla,
                                  responseTime: { ...draft.sla.responseTime, overrides: next },
                                },
                              });
                            }}
                            className="rounded p-1 text-[#9CA3AF] hover:bg-[#EF4444]/15 hover:text-[#EF4444]"
                            title="Remove override"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                    <tr className="bg-[#0B0F19]/60">
                      <td className="px-3 py-2">
                        <input
                          type="text"
                          value={newOvLabel}
                          onChange={(e) => setNewOvLabel(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && handleAddOverride()}
                          placeholder="e.g. UJ01_Login or CMS"
                          className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          min={1}
                          value={newOvThreshold}
                          onChange={(e) => setNewOvThreshold(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && handleAddOverride()}
                          className="metric-num w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                        />
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={handleAddOverride}
                          disabled={!newOvLabel.trim()}
                          className="inline-flex items-center gap-1 rounded bg-[#06B6D4]/20 px-2 py-1 text-[11px] font-medium text-[#22D3EE] hover:bg-[#06B6D4]/30 disabled:opacity-40"
                        >
                          <Plus className="h-3 w-3" />
                          Add
                        </button>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Global Rules Grid */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {/* Error Rate */}
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#F9FAFB]">Error Rate (&le;)</span>
                <input
                  type="checkbox"
                  checked={draft.sla.rules.errorRate.enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        rules: {
                          ...draft.sla.rules,
                          errorRate: { ...draft.sla.rules.errorRate, enabled: e.target.checked },
                        },
                      },
                    })
                  }
                  className="h-4 w-4 accent-[#06B6D4]"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={0.1}
                  value={draft.sla.rules.errorRate.threshold}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        rules: {
                          ...draft.sla.rules,
                          errorRate: {
                            ...draft.sla.rules.errorRate,
                            threshold: Number(e.target.value) || 0,
                          },
                        },
                      },
                    })
                  }
                  className="metric-num w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
                <span className="text-xs text-[#9CA3AF]">%</span>
              </div>
            </div>

            {/* Throughput */}
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#F9FAFB]">Throughput (&ge;)</span>
                <input
                  type="checkbox"
                  checked={draft.sla.rules.throughput.enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        rules: {
                          ...draft.sla.rules,
                          throughput: { ...draft.sla.rules.throughput, enabled: e.target.checked },
                        },
                      },
                    })
                  }
                  className="h-4 w-4 accent-[#06B6D4]"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  step={0.1}
                  value={draft.sla.rules.throughput.threshold}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        rules: {
                          ...draft.sla.rules,
                          throughput: {
                            ...draft.sla.rules.throughput,
                            threshold: Number(e.target.value) || 0,
                          },
                        },
                      },
                    })
                  }
                  className="metric-num w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
                <span className="text-xs text-[#9CA3AF]">req/s</span>
              </div>
            </div>

            {/* Virtual Users */}
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#F9FAFB]">Virtual Users (&ge;)</span>
                <input
                  type="checkbox"
                  checked={draft.sla.rules.totalUsers.enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        rules: {
                          ...draft.sla.rules,
                          totalUsers: { ...draft.sla.rules.totalUsers, enabled: e.target.checked },
                        },
                      },
                    })
                  }
                  className="h-4 w-4 accent-[#06B6D4]"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={draft.sla.rules.totalUsers.threshold}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sla: {
                        ...draft.sla,
                        rules: {
                          ...draft.sla.rules,
                          totalUsers: {
                            ...draft.sla.rules.totalUsers,
                            threshold: Number(e.target.value) || 1,
                          },
                        },
                      },
                    })
                  }
                  className="metric-num w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
                <span className="text-xs text-[#9CA3AF]">VUs</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: AI EXECUTIVE SUMMARY */}
      {subTab === 'ai' && (
        <div className="space-y-4">
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] pb-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  AI Provider &amp; Model
                </h3>
                <p className="text-[11px] text-[#9CA3AF]">
                  Powers the on-demand <span className="text-[#22D3EE]">AI Summary</span> button and static HTML reports.
                </p>
              </div>
              <button
                type="button"
                onClick={handleTestAi}
                disabled={testingAi}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-3 py-1.5 text-xs font-medium text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-50"
              >
                {testingAi ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                Test Connection
              </button>
            </div>

            {testAiResult && (
              <div
                className={`flex items-center justify-between rounded-md border px-3 py-2 text-xs ${
                  testAiResult.ok
                    ? 'border-[#10B981]/40 bg-[#10B981]/10 text-[#34D399]'
                    : 'border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
                }`}
              >
                <span>{testAiResult.message}</span>
                {testAiResult.latencyMs !== undefined && (
                  <span className="metric-num text-[11px] opacity-80">{testAiResult.latencyMs} ms</span>
                )}
              </div>
            )}

            {/* Explicit Active Provider Selector */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[#9CA3AF]">
                Active AI Provider (explicitly chosen — no automatic fallback)
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 max-w-lg">
                {(['gemini', 'amplify'] as const).map((p) => {
                  const active = draft.ai.provider === p;
                  const savedProviders = draft.ai.providers ?? {
                    gemini: { url: GEMINI_DEFAULT_URL, modelId: 'gemini-2.5-flash' },
                    amplify: { url: AMPLIFY_DEFAULT_URL, modelId: '19b89d52-23cf-463d-a5bb-c2896a0f8661' },
                  };
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => {
                        const nextProviders = {
                          ...savedProviders,
                          [draft.ai.provider]: {
                            url: draft.ai.aiUrl,
                            modelId: draft.ai.aiModelId,
                          },
                        };
                        setTestAiResult(null);
                        setDraft({
                          ...draft,
                          ai: {
                            ...draft.ai,
                            provider: p,
                            providers: nextProviders,
                            aiUrl: nextProviders[p].url,
                            aiModelId: nextProviders[p].modelId,
                          },
                        });
                      }}
                      className={`flex items-start justify-between rounded-md border px-3 py-2.5 text-left text-xs font-medium transition-colors ${
                        active
                          ? 'border-[#06B6D4] bg-[#06B6D4]/15 text-[#22D3EE]'
                          : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                      }`}
                    >
                      <div>
                        <div className="font-semibold">
                          {p === 'gemini' ? 'Google Gemini' : 'Planit Amplify'}
                        </div>
                        <div className="mt-0.5 text-[10px] opacity-75">
                          {p === 'gemini' ? 'gemini-2.5-flash / pro' : 'Enterprise Completion API'}
                        </div>
                      </div>
                      {active && (
                        <span className="rounded-full border border-[#10B981]/40 bg-[#10B981]/20 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider text-[#34D399]">
                          Active
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  {draft.ai.provider === 'gemini' ? 'Gemini' : 'Amplify'} Endpoint URL
                </label>
                <input
                  type="text"
                  value={draft.ai.aiUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    const baseProviders = draft.ai.providers ?? {
                      gemini: { url: GEMINI_DEFAULT_URL, modelId: 'gemini-2.5-flash' },
                      amplify: { url: AMPLIFY_DEFAULT_URL, modelId: '19b89d52-23cf-463d-a5bb-c2896a0f8661' },
                    };
                    setDraft({
                      ...draft,
                      ai: {
                        ...draft.ai,
                        aiUrl: nextUrl,
                        providers: {
                          ...baseProviders,
                          [draft.ai.provider]: {
                            ...baseProviders[draft.ai.provider],
                            url: nextUrl,
                          },
                        },
                      },
                    });
                  }}
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  {draft.ai.provider === 'gemini' ? 'Gemini' : 'Amplify'} Model ID
                </label>
                <input
                  type="text"
                  value={draft.ai.aiModelId}
                  onChange={(e) => {
                    const nextModel = e.target.value;
                    const baseProviders = draft.ai.providers ?? {
                      gemini: { url: GEMINI_DEFAULT_URL, modelId: 'gemini-2.5-flash' },
                      amplify: { url: AMPLIFY_DEFAULT_URL, modelId: '19b89d52-23cf-463d-a5bb-c2896a0f8661' },
                    };
                    setDraft({
                      ...draft,
                      ai: {
                        ...draft.ai,
                        aiModelId: nextModel,
                        providers: {
                          ...baseProviders,
                          [draft.ai.provider]: {
                            ...baseProviders[draft.ai.provider],
                            modelId: nextModel,
                          },
                        },
                      },
                    });
                  }}
                  placeholder={draft.ai.provider === 'gemini' ? 'gemini-2.5-flash' : 'Model UUID'}
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            </div>

            {/* Secrets Card */}
            <div className="rounded-md border border-[#1F2937] bg-[#0B0F19]/80 p-3.5 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#F9FAFB]">
                <KeyRound className="h-3.5 w-3.5 text-[#F59E0B]" />
                API Credentials (stored in git-ignored <code className="text-[#22D3EE]">secrets.yaml</code>)
              </div>

              {draft.ai.provider === 'gemini' ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="text-[#9CA3AF]">
                      Gemini API Key Status:{' '}
                      {clearGeminiKey ? (
                        <strong className="text-[#F59E0B]">Will be cleared on save</strong>
                      ) : draft.ai.hasGeminiKey ? (
                        <strong className="text-[#10B981]">
                          Saved ({draft.ai.geminiKeyMasked})
                        </strong>
                      ) : draft.ai.hasGeminiEnvVar ? (
                        <strong className="text-[#06B6D4]">Using GEMINI_API_KEY env var</strong>
                      ) : (
                        <strong className="text-[#EF4444]">Not configured</strong>
                      )}
                    </span>
                    {draft.ai.hasGeminiKey && !clearGeminiKey && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearGeminiKey(true);
                          setNewGeminiKey('');
                        }}
                        className="text-[11px] text-[#EF4444] hover:underline"
                      >
                        Clear saved key
                      </button>
                    )}
                  </div>
                  <input
                    type="password"
                    autoComplete="off"
                    value={newGeminiKey}
                    onChange={(e) => {
                      setNewGeminiKey(e.target.value);
                      if (e.target.value) setClearGeminiKey(false);
                    }}
                    placeholder={
                      draft.ai.hasGeminiKey
                        ? 'Leave blank to keep existing key, or paste new key to replace...'
                        : 'Paste your Gemini API key (AIza...)'
                    }
                    className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="text-[#9CA3AF]">
                      Amplify Token Status:{' '}
                      {clearAmplifyToken ? (
                        <strong className="text-[#F59E0B]">Will be cleared on save</strong>
                      ) : draft.ai.hasAmplifyToken ? (
                        <strong className="text-[#10B981]">
                          Saved ({draft.ai.amplifyTokenMasked})
                        </strong>
                      ) : (
                        <strong className="text-[#EF4444]">Not configured</strong>
                      )}
                    </span>
                    {draft.ai.hasAmplifyToken && !clearAmplifyToken && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearAmplifyToken(true);
                          setNewAmplifyToken('');
                        }}
                        className="text-[11px] text-[#EF4444] hover:underline"
                      >
                        Clear saved token
                      </button>
                    )}
                  </div>
                  <input
                    type="password"
                    autoComplete="off"
                    value={newAmplifyToken}
                    onChange={(e) => {
                      setNewAmplifyToken(e.target.value);
                      if (e.target.value) setClearAmplifyToken(false);
                    }}
                    placeholder={
                      draft.ai.hasAmplifyToken
                        ? 'Leave blank to keep existing token, or paste new token to replace...'
                        : 'Paste your Amplify API token...'
                    }
                    className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
              )}
            </div>

            {/* Collapsible Prompt Template */}
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowPromptEditor((v) => !v)}
                className="text-xs font-medium text-[#22D3EE] hover:underline"
              >
                {showPromptEditor ? 'Hide' : 'Edit'} Static Report AI Prompt Template
              </button>
              {showPromptEditor && (
                <textarea
                  rows={10}
                  value={draft.ai.aiPromptTemplate}
                  onChange={(e) =>
                    setDraft({ ...draft, ai: { ...draft.ai, aiPromptTemplate: e.target.value } })
                  }
                  className="mt-2 w-full rounded-md border border-[#1F2937] bg-[#0B0F19] p-2.5 font-mono text-[11px] text-[#E5E7EB] focus:border-[#06B6D4] focus:outline-none"
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: LABEL FILTERS (INCLUSIONS + EXCLUSIONS) */}
      {subTab === 'exclusions' && (
        <div className="space-y-4">
          {/* Global Label Inclusions (Allowlist) */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Global Label Inclusions (Allowlist — Optional)
              </h3>
              <p className="text-[11px] text-[#9CA3AF]">
                When empty, all labels are included. When 1 or more rules are set, <strong>only</strong> matching labels are included across KPIs, charts, tables, and Trends. Supports starts-with prefixes (e.g. <code className="text-[#22D3EE]">UJ</code>, <code className="text-[#22D3EE]">UJ1_</code>), exact names, or regex (<code className="text-[#22D3EE]">/^UJ\d+_/i</code>).
              </p>
            </div>

            <div className="flex gap-2 max-w-lg">
              <input
                type="text"
                value={newInclusion}
                onChange={(e) => setNewInclusion(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAddInclusion()}
                placeholder="Add prefix, exact label, or /regex/ (e.g. UJ or /^UJ\\d+_/i)"
                className="flex-1 rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
              />
              <button
                type="button"
                onClick={handleAddInclusion}
                disabled={!newInclusion.trim()}
                className="inline-flex items-center gap-1 rounded-md bg-[#06B6D4]/20 px-3 py-1.5 text-xs font-medium text-[#22D3EE] hover:bg-[#06B6D4]/30 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                Add
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              {(draft.exclusions.inclusions || []).length === 0 ? (
                <span className="text-[11px] italic text-[#6B7280]">
                  No inclusion rules active — all non-excluded labels are shown.
                </span>
              ) : (
                (draft.exclusions.inclusions || []).map((lbl) => (
                  <span
                    key={lbl}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[#06B6D4]/40 bg-[#06B6D4]/10 px-2.5 py-1 text-xs font-medium text-[#22D3EE]"
                  >
                    <span>{lbl}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          exclusions: {
                            ...draft.exclusions,
                            inclusions: (draft.exclusions.inclusions || []).filter((x) => x !== lbl),
                          },
                        })
                      }
                      className="text-[#22D3EE]/70 hover:text-[#EF4444]"
                      title="Remove inclusion rule"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))
              )}
            </div>
          </div>

          {/* Global Label Exclusions (Blocklist) */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Global Label Exclusions (Blocklist)
              </h3>
              <p className="text-[11px] text-[#9CA3AF]">
                Transactions matching these exact labels are always hidden from KPIs, tables, and charts (applied even if matched by an inclusion rule).
              </p>
            </div>

          <div className="flex gap-2 max-w-lg">
            <input
              type="text"
              value={newExclusion}
              onChange={(e) => setNewExclusion(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleAddExclusion()}
              placeholder="Add transaction label to exclude (e.g. c_Thinktime)"
              className="flex-1 rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
            />
            <button
              type="button"
              onClick={handleAddExclusion}
              disabled={!newExclusion.trim()}
              className="inline-flex items-center gap-1 rounded-md bg-[#06B6D4]/20 px-3 py-1.5 text-xs font-medium text-[#22D3EE] hover:bg-[#06B6D4]/30 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {draft.exclusions.labels.map((lbl) => (
              <span
                key={lbl}
                className="inline-flex items-center gap-1.5 rounded-full border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-xs text-[#E5E7EB]"
              >
                <span>{lbl}</span>
                <button
                  type="button"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      exclusions: {
                        ...draft.exclusions,
                        labels: draft.exclusions.labels.filter((x) => x !== lbl),
                      },
                    })
                  }
                  className="text-[#9CA3AF] hover:text-[#EF4444]"
                  title="Remove exclusion"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>

          <div className="border-t border-[#1F2937] pt-3">
            <div className="text-[11px] font-medium text-[#9CA3AF] mb-1.5">
              Built-in Hardcoded Exclusions (always excluded):
            </div>
            <div className="flex flex-wrap gap-2">
              {draft.exclusions.hardcoded.map((h) => (
                <span
                  key={h}
                  className="rounded-full border border-[#EF4444]/30 bg-[#EF4444]/10 px-2.5 py-0.5 text-[11px] text-[#FCA5A5]"
                >
                  *{h}*
                </span>
              ))}
            </div>
          </div>
          </div>
        </div>
      )}

      {/* TAB 4: MANAGE RUNS */}
      {subTab === 'runs' && (
        <div className="space-y-4">
          {/* Register New Run Card */}
          <form
            onSubmit={handleRegisterRun}
            className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] pb-2.5">
              <div>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  <Upload className="h-3.5 w-3.5 text-[#06B6D4]" />
                  Register New Test Run (Pure Node.js / DuckDB)
                </h3>
                <p className="text-[11px] text-[#9CA3AF]">
                  CSV naming convention: <code className="text-[#22D3EE]">&lt;Project&gt;_&lt;TestType&gt;_&lt;App&gt;_&lt;BuildId&gt;_&lt;Timestamp&gt;.csv</code>
                </p>
              </div>
              <div className="flex items-center gap-2">
                {onOpenRegisterView && (
                  <button
                    type="button"
                    onClick={onOpenRegisterView}
                    className="rounded border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-2.5 py-1 text-[11px] font-medium text-[#22D3EE] hover:bg-[#06B6D4]/25"
                  >
                    Open Full Register Page →
                  </button>
                )}
                <div className="inline-flex rounded border border-[#1F2937] bg-[#0B0F19] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setRegMode('upload')}
                    className={`rounded px-2 py-0.5 font-medium ${
                      regMode === 'upload' ? 'bg-[#06B6D4]/20 text-[#22D3EE]' : 'text-[#9CA3AF]'
                    }`}
                  >
                    Upload CSVs
                  </button>
                  <button
                    type="button"
                    onClick={() => setRegMode('folder')}
                    className={`rounded px-2 py-0.5 font-medium ${
                      regMode === 'folder' ? 'bg-[#06B6D4]/20 text-[#22D3EE]' : 'text-[#9CA3AF]'
                    }`}
                  >
                    Server Folder
                  </button>
                </div>
                <select
                  value={regTool}
                  onChange={(e) => setRegTool(e.target.value)}
                  className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="auto">Auto-Detect</option>
                  {Object.values(draft?.sources?.profiles || {}).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                  {(!draft?.sources?.profiles || Object.keys(draft.sources.profiles).length === 0) && (
                    <>
                      <option value="jmeter">Apache JMeter</option>
                      <option value="neoload">Tricentis NeoLoad</option>
                    </>
                  )}
                </select>
              </div>
            </div>

            {regStatus && (
              <div
                className={`rounded border px-3 py-2 text-xs ${
                  regStatus.ok
                    ? 'border-[#10B981]/40 bg-[#10B981]/10 text-[#34D399]'
                    : 'border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
                }`}
              >
                {regStatus.text}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {regMode === 'upload' ? (
                <label className="flex flex-1 min-w-[260px] cursor-pointer items-center justify-between gap-2 rounded-md border border-dashed border-[#374151] bg-[#0B0F19] px-3 py-2 text-xs text-[#9CA3AF] hover:border-[#06B6D4]/60">
                  <span className="truncate">
                    {regFiles.length > 0
                      ? `${regFiles.length} file(s): ${regFiles.map((f) => f.name).join(', ')}`
                      : 'Click to select one or more .csv, .jtl, .tsv, or .log result files...'}
                  </span>
                  <input
                    type="file"
                    accept=".csv,.jtl,.tsv,.log"
                    multiple
                    onChange={(e) => setRegFiles(Array.from(e.target.files || []))}
                    className="hidden"
                  />
                  <span className="shrink-0 rounded bg-[#1F2937] px-2 py-0.5 text-[11px] font-medium text-[#F9FAFB]">
                    Browse
                  </span>
                </label>
              ) : (
                <input
                  type="text"
                  value={regFolder}
                  onChange={(e) => setRegFolder(e.target.value)}
                  placeholder="e.g. C:\Projects\Reports\perf-delta\RawResults\10008"
                  className="flex-1 min-w-[260px] rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2 font-mono text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                />
              )}
              <button
                type="submit"
                disabled={registering || (regMode === 'upload' ? regFiles.length === 0 : !regFolder.trim())}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#06B6D4] px-3.5 py-2 text-xs font-semibold text-[#0B0F19] hover:bg-[#22D3EE] disabled:opacity-40"
              >
                {registering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                {registering ? 'Ingesting...' : 'Register Run'}
              </button>
            </div>
            {(regNeedsManualMeta || regRunId || regTest) && (
              <div className="rounded-md border border-[#06B6D4]/30 bg-[#06B6D4]/5 p-2.5 space-y-1.5">
                <div className="text-[10.5px] font-semibold text-[#22D3EE]">
                  Manual Run Metadata (Required for non-5-segment filenames)
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <input
                    type="text"
                    value={regProject}
                    onChange={(e) => setRegProject(e.target.value)}
                    placeholder="Project (e.g. ECAN)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={regTest}
                    onChange={(e) => setRegTest(e.target.value)}
                    placeholder="Test Type (e.g. PeakLoad)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={regApp}
                    onChange={(e) => setRegApp(e.target.value)}
                    placeholder="App Name (e.g. API)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={regRunId}
                    onChange={(e) => setRegRunId(e.target.value)}
                    placeholder="Build ID (e.g. 10010)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
              </div>
            )}
          </form>

          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-3">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Registered Vault Runs ({vaultRuns.length})
              </h3>
              <p className="text-[11px] text-[#9CA3AF]">
                Permanently remove invalid or accidental runs from <code className="text-[#22D3EE]">Performance_Vault.db</code> (purges raw samples, pre-aggregated tables, and saved AI summaries).
              </p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#0B0F19] text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                <tr>
                  <th className="px-3.5 py-2">Run ID</th>
                  <th className="px-3.5 py-2">Test Name</th>
                  <th className="px-3.5 py-2">Date</th>
                  <th className="px-3.5 py-2 text-right">Samples</th>
                  <th className="px-3.5 py-2 text-right">Peak VUs</th>
                  <th className="px-3.5 py-2 text-right">P95 (ms)</th>
                  <th className="px-3.5 py-2 text-right">Error %</th>
                  <th className="px-3.5 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2937]">
                {vaultRuns.map((r) => {
                  const rawId = r.id.replace(/^vault-[a-z0-9_]+-/i, '');
                  return (
                    <tr key={r.id} className="hover:bg-[#1F2937]/40">
                      <td className="metric-num px-3.5 py-2 font-semibold text-[#22D3EE]">#{rawId}</td>
                      <td className="px-3.5 py-2 font-medium text-[#F9FAFB]">{r.name}</td>
                      <td className="metric-num px-3.5 py-2 text-[#9CA3AF]">{r.startedAt.slice(0, 10)}</td>
                      <td className="metric-num px-3.5 py-2 text-right text-[#9CA3AF]">
                        {r.summary.totalRequests.toLocaleString()}
                      </td>
                      <td className="metric-num px-3.5 py-2 text-right text-[#F9FAFB]">
                        {r.summary.peakVUs.toLocaleString()}
                      </td>
                      <td className="metric-num px-3.5 py-2 text-right font-semibold text-[#F59E0B]">
                        {Math.round(r.summary.p95ResponseTimeMs).toLocaleString()}
                      </td>
                      <td
                        className={`metric-num px-3.5 py-2 text-right font-semibold ${
                          r.summary.errorRatePct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]'
                        }`}
                      >
                        {r.summary.errorRatePct.toFixed(2)}%
                      </td>
                      <td className="px-3.5 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteTarget(r);
                            setDeleteConfirmText('');
                          }}
                          className="inline-flex items-center gap-1 rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2 py-1 text-[11px] font-medium text-[#FCA5A5] hover:bg-[#EF4444]/20"
                        >
                          <Trash2 className="h-3 w-3" />
                          Delete
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {vaultRuns.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-xs text-[#9CA3AF]">
                      No registered runs in Performance_Vault.db.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          </div>
        </div>
      )}

      {/* Delete Run Confirmation Modal */}
      {deleteTarget && (() => {
        const rawId = deleteTarget.id.replace(/^vault-[a-z0-9_]+-/i, '');
        const canConfirm = deleteConfirmText.trim() === rawId;
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
            onClick={() => !deletingRun && setDeleteTarget(null)}
          >
            <div
              className="w-full max-w-md rounded-lg border border-[#EF4444]/40 bg-[#111827] shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-[#1F2937] px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#FCA5A5]">
                  <AlertTriangle className="h-4 w-4 text-[#EF4444]" />
                  Delete Test Run #{rawId}
                </div>
                <button
                  type="button"
                  disabled={deletingRun}
                  onClick={() => setDeleteTarget(null)}
                  className="rounded p-1 text-[#9CA3AF] hover:bg-[#1F2937] hover:text-[#F9FAFB]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-3 p-4 text-xs">
                <p className="text-[#D1D5DB]">
                  This will permanently delete <strong className="text-[#F9FAFB]">{deleteTarget.name}</strong> ({deleteTarget.summary.totalRequests.toLocaleString()} samples) from <code className="text-[#22D3EE]">Performance_Vault.db</code> across raw data, aggregated tables, and saved AI summaries.
                </p>
                <div>
                  <label className="mb-1 block text-[11px] text-[#9CA3AF]">
                    Type <code className="font-bold text-[#FCA5A5]">{rawId}</code> to confirm:
                  </label>
                  <input
                    type="text"
                    value={deleteConfirmText}
                    onChange={(e) => setDeleteConfirmText(e.target.value)}
                    autoFocus
                    placeholder={rawId}
                    className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 font-mono text-xs text-[#F9FAFB] focus:border-[#EF4444] focus:outline-none"
                  />
                </div>
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={deletingRun}
                    onClick={() => setDeleteTarget(null)}
                    className="rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-1.5 text-xs text-[#9CA3AF] hover:text-[#F9FAFB]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={!canConfirm || deletingRun}
                    onClick={handleConfirmDeleteRun}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#EF4444] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#DC2626] disabled:opacity-40"
                  >
                    {deletingRun ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    Permanently Delete
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* TAB 5: GENERAL & PATHS */}
      {subTab === 'general' && (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div>
              <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                Project Name
              </label>
              <input
                type="text"
                value={draft.general.project}
                onChange={(e) =>
                  setDraft({ ...draft, general: { ...draft.general, project: e.target.value } })
                }
                placeholder="e.g. ECAN Performance"
                className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                Report Version
              </label>
              <input
                type="text"
                value={draft.general.version}
                onChange={(e) =>
                  setDraft({ ...draft, general: { ...draft.general, version: e.target.value } })
                }
                className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Dark Theme
                </label>
                <select
                  value={draft.general.darkTheme || 'cyber-slate'}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: {
                        ...draft.general,
                        darkTheme: e.target.value as typeof draft.general.darkTheme,
                      },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="cyber-slate">Cyber Slate</option>
                  <option value="obsidian">Obsidian Graphite</option>
                  <option value="midnight-indigo">Midnight Indigo</option>
                  <option value="coastal-dusk">Coastal Dusk</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Light Theme (Low-Glare)
                </label>
                <select
                  value={draft.general.lightTheme || 'soft-slate'}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: {
                        ...draft.general,
                        lightTheme: e.target.value as typeof draft.general.lightTheme,
                      },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="soft-slate">Soft Slate</option>
                  <option value="warm-stone">Warm Stone</option>
                  <option value="sage-olive">Sage Olive</option>
                </select>
              </div>
            </div>
          </div>

          <div className="space-y-2.5 border-t border-[#1F2937] pt-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Source Timezone (Raw DB / CSV)
                </label>
                <input
                  list="perf-delta-tz-list"
                  value={draft.general.sourceTimezone || 'UTC'}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: { ...draft.general, sourceTimezone: e.target.value },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Display Timezone (Charts &amp; Reports)
                </label>
                <input
                  list="perf-delta-tz-list"
                  value={draft.general.displayTimezone}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: { ...draft.general, displayTimezone: e.target.value },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
                <datalist id="perf-delta-tz-list">
                  {COMMON_TIMEZONES.map((tz) => (
                    <option key={tz} value={tz} />
                  ))}
                </datalist>
              </div>

              <div className="flex items-end pb-1.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#E5E7EB]">
                  <input
                    type="checkbox"
                    checked={draft.general.showTimezoneAbbr}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        general: { ...draft.general, showTimezoneAbbr: e.target.checked },
                      })
                    }
                    className="h-4 w-4 accent-[#06B6D4]"
                  />
                  Show timezone abbr (NZDT / UTC)
                </label>
              </div>
            </div>
            <p className="text-[11px] text-[#9CA3AF]">
              Set <strong>Source Timezone</strong> to <code className="text-[#22D3EE]">Pacific/Auckland</code> if your raw DB/CSV timestamps are already in NZDT/NZST, or <code className="text-[#22D3EE]">UTC</code> if recorded as UTC epoch (automatically DST-converted to Display Timezone).
            </p>
          </div>

          <div className="space-y-3 border-t border-[#1F2937] pt-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Workspace File Paths
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  DuckDB Vault Path
                </label>
                <input
                  type="text"
                  value={draft.general.databasePath}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: { ...draft.general, databasePath: e.target.value },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 font-mono text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  SLA YAML Path
                </label>
                <input
                  type="text"
                  value={draft.general.slaFilePath}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: { ...draft.general, slaFilePath: e.target.value },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 font-mono text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Static Reports Output Dir
                </label>
                <input
                  type="text"
                  value={draft.general.outputDir}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      general: { ...draft.general, outputDir: e.target.value },
                    })
                  }
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 font-mono text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            </div>
          </div>

          {/* Admin Password Rotation */}
          <form onSubmit={handleChangePassword} className="space-y-3 border-t border-[#1F2937] pt-3">
            <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              <KeyRound className="h-3.5 w-3.5 text-[#F59E0B]" />
              Admin Account Security
            </div>
            {pwMsg && (
              <div
                className={`rounded border px-3 py-1.5 text-xs ${
                  pwMsg.ok
                    ? 'border-[#10B981]/40 bg-[#10B981]/10 text-[#34D399]'
                    : 'border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
                }`}
              >
                {pwMsg.text}
              </div>
            )}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <input
                type="password"
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
                placeholder="Current password"
                required
                className="rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
              />
              <input
                type="password"
                value={nextPw}
                onChange={(e) => setNextPw(e.target.value)}
                placeholder="New password (min 6 chars)"
                required
                minLength={6}
                className="rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
              />
              <button
                type="submit"
                disabled={updatingPw || !curPw || nextPw.length < 6}
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-3 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-40"
              >
                {updatingPw ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
                Update Password
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Sticky Unsaved Changes Bar */}
      {isDirty && (
        <div className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-lg border border-[#06B6D4]/50 bg-[#111827]/95 px-4 py-2.5 shadow-2xl backdrop-blur">
          <span className="text-xs font-medium text-[#F9FAFB]">You have unsaved changes</span>
          <button
            type="button"
            onClick={handleDiscard}
            disabled={saving}
            className="inline-flex items-center gap-1 rounded-md border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-xs text-[#9CA3AF] hover:text-[#F9FAFB]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Discard
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#06B6D4] px-3 py-1 text-xs font-semibold text-[#0B0F19] hover:bg-[#22D3EE] disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Save &amp; Apply
          </button>
        </div>
      )}
    </div>
  );
};
