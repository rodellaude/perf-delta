/**
 * Dedicated Test Run Registration View (`dashboard-ui/src/components/RegisterRunView.tsx`)
 *
 * Admin-only top-level workflow for registering JMeter / NeoLoad CSV results directly into
 * `Data/Performance_Vault.db` via `POST /api/runs/register` and `POST /api/runs/inspect-path`.
 * Supports drag-and-drop multi-CSV uploads, server folder or single `.csv` file paths,
 * instant pre-ingestion filename & duplicate Build ID validation, `replaceExisting`, and
 * optional label prefix filtering.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  FolderOpen,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Terminal,
  UploadCloud,
  X,
  XCircle,
} from 'lucide-react';
import { PerformanceTestRun } from '../types/performance';

interface RegisterRunViewProps {
  vaultRuns: PerformanceTestRun[];
  onRunRegistered: (newRunId: string) => Promise<void> | void;
  onOpenRun: (runId: string) => void;
}

interface ParsedCsvMeta {
  basename: string;
  project_name: string;
  test_name: string;
  app_name: string;
  run_id: string;
}

interface PreviewFileItem {
  name: string;
  sizeBytes: number;
  parsed: ParsedCsvMeta | null;
  error: string | null;
}

interface InspectPathResponse {
  ok: boolean;
  resolvedPath?: string;
  isFile?: boolean;
  files?: PreviewFileItem[];
  uniqueRunIds?: string[];
  uniqueApps?: string[];
  existingRunInVault?: boolean;
  error?: string;
}

interface RegisterSuccessResult {
  runId: string;
  sequenceNum: number;
  projectName: string;
  testName: string;
  apps?: string[];
  totalSamples: number;
  peakVUs: number;
  p95Rt: number;
  elapsedMs: number;
  replaced?: boolean;
  toolType?: string;
}

function parseCsvFilenameClient(name: string): { parsed: ParsedCsvMeta | null; error: string | null } {
  const base = name.split(/[/\\]/).pop() || name;
  if (!/\.(csv|jtl|tsv|log)$/i.test(base)) {
    return { parsed: null, error: 'Unsupported file (expected .csv, .jtl, .tsv, or .log)' };
  }
  const stem = base.replace(/\.(csv|jtl|tsv|log)$/i, '');
  const parts = stem.split('_');
  if (parts.length < 4) {
    return {
      parsed: null,
      error: 'Non-standard filename — fill Manual Run Metadata below',
    };
  }
  const project_name = parts[0].trim();
  const test_name = parts[1].trim();
  const app_name = parts[2].trim();
  const run_id = parts[3].trim();
  if (!project_name || !test_name || !app_name || !run_id) {
    return { parsed: null, error: 'Empty metadata segment — fill Manual Run Metadata below' };
  }
  return {
    parsed: { basename: base, project_name, test_name, app_name, run_id },
    error: null,
  };
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function extractRawBuildId(id: string): string {
  return id.replace(/^vault-[a-z0-9_]+-/i, '').trim();
}

const FALLBACK_TOOL_OPTIONS = [
  { id: 'jmeter', name: 'Apache JMeter' },
  { id: 'neoload', name: 'Tricentis NeoLoad' },
  { id: 'k6', name: 'Grafana k6' },
  { id: 'loadrunner', name: 'OpenText LoadRunner' },
  { id: 'gatling', name: 'Gatling' },
  { id: 'locust', name: 'Locust' },
];

export const RegisterRunView: React.FC<RegisterRunViewProps> = ({
  vaultRuns,
  onRunRegistered,
  onOpenRun,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [toolOptions, setToolOptions] = useState<{ id: string; name: string }[]>(FALLBACK_TOOL_OPTIONS);
  const [defaultWorkspaceTool, setDefaultWorkspaceTool] = useState<string>('jmeter');
  const [toolType, setToolType] = useState<string>('jmeter');
  const [sourceMode, setSourceMode] = useState<'upload' | 'path'>('upload');
  const [dragActive, setDragActive] = useState(false);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [serverPath, setServerPath] = useState('');
  const [inspectingPath, setInspectingPath] = useState(false);
  const [pathPreview, setPathPreview] = useState<InspectPathResponse | null>(null);

  const [manualProject, setManualProject] = useState('');
  const [manualTest, setManualTest] = useState('');
  const [manualApp, setManualApp] = useState('');
  const [manualRunId, setManualRunId] = useState('');

  const [replaceExisting, setReplaceExisting] = useState(false);
  const [labelFilterParam, setLabelFilterParam] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitResult, setSubmitResult] = useState<RegisterSuccessResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/settings')
      .then((r) => r.json())
      .then((d) => {
        if (cancelled || !d?.ok) return;
        const src = d.settings?.sources;
        if (src?.profiles && Array.isArray(src.profiles) && src.profiles.length > 0) {
          setToolOptions(src.profiles.map((p: { id: string; name: string }) => ({ id: p.id, name: p.name })));
        }
        if (src?.defaultToolType) {
          setDefaultWorkspaceTool(String(src.defaultToolType));
          setToolType(String(src.defaultToolType));
        }
        if (d.settings?.general?.project) {
          setManualProject((cur) => cur || String(d.settings.general.project));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const existingBuildIds = useMemo(() => {
    const set = new Set<string>();
    for (const r of vaultRuns) {
      set.add(extractRawBuildId(r.id));
    }
    return set;
  }, [vaultRuns]);

  const uploadPreview = useMemo(() => {
    const items: PreviewFileItem[] = selectedFiles.map((f) => {
      const { parsed, error } = parseCsvFilenameClient(f.name);
      return { name: f.name, sizeBytes: f.size, parsed, error };
    });
    const uniqueRunIds = [...new Set(items.filter((i) => i.parsed).map((i) => i.parsed!.run_id))];
    const uniqueApps = [...new Set(items.filter((i) => i.parsed).map((i) => i.parsed!.app_name))];
    const existingRunInVault = uniqueRunIds.length === 1 && existingBuildIds.has(uniqueRunIds[0]);
    return { files: items, uniqueRunIds, uniqueApps, existingRunInVault };
  }, [selectedFiles, existingBuildIds]);

  const activePreview = sourceMode === 'upload' ? uploadPreview : pathPreview?.ok ? {
    files: pathPreview.files || [],
    uniqueRunIds: pathPreview.uniqueRunIds || [],
    uniqueApps: pathPreview.uniqueApps || [],
    existingRunInVault: Boolean(pathPreview.existingRunInVault),
  } : null;

  const unparsedFilesCount = activePreview ? activePreview.files.filter((f) => !f.parsed).length : 0;
  const unsupportedExtCount = activePreview
    ? activePreview.files.filter((f) => !/\.(csv|jtl|tsv|log)$/i.test(f.name)).length
    : 0;
  const manualMetaComplete = Boolean(
    manualProject.trim() && manualTest.trim() && manualApp.trim() && manualRunId.trim()
  );
  const needsManualMeta = unparsedFilesCount > 0 && unsupportedExtCount === 0;
  const effectiveRunId = manualRunId.trim() || activePreview?.uniqueRunIds?.[0] || '';
  const hasMixedBuildIds = Boolean(!manualRunId.trim() && activePreview && activePreview.uniqueRunIds.length > 1);
  const isExistingEffectiveRun = Boolean(effectiveRunId && existingBuildIds.has(effectiveRunId));
  const isDuplicateBlocked = Boolean(isExistingEffectiveRun && !replaceExisting);
  const totalSizeBytes = activePreview
    ? activePreview.files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0)
    : 0;

  const firstParsed = activePreview?.files.find((f) => f.parsed)?.parsed || null;

  const canSubmit = (() => {
    if (submitting) return false;
    if (sourceMode === 'upload') {
      if (selectedFiles.length === 0) return false;
      if (unsupportedExtCount > 0) return false;
      if (needsManualMeta && !manualMetaComplete) return false;
      if (hasMixedBuildIds || isDuplicateBlocked) return false;
      return true;
    }
    if (!serverPath.trim()) return false;
    if (pathPreview?.ok) {
      if (unsupportedExtCount > 0) return false;
      if (needsManualMeta && !manualMetaComplete) return false;
      if (hasMixedBuildIds || isDuplicateBlocked) return false;
    }
    return true;
  })();

  const addDroppedOrPickedFiles = (incoming: FileList | File[]) => {
    setSubmitError(null);
    setSubmitResult(null);
    const arr = Array.from(incoming);
    if (arr.length === 0) return;
    setSelectedFiles((prev) => {
      const map = new Map<string, File>();
      for (const f of prev) map.set(`${f.name}|${f.size}`, f);
      for (const f of arr) map.set(`${f.name}|${f.size}`, f);
      return [...map.values()];
    });
  };

  const handleInspectPath = async () => {
    if (!serverPath.trim()) return;
    setInspectingPath(true);
    setSubmitError(null);
    setSubmitResult(null);
    setPathPreview(null);
    try {
      const resp = await fetch('/api/runs/inspect-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetPath: serverPath.trim() }),
      });
      const data: InspectPathResponse = await resp.json();
      setPathPreview(data);
      if (!resp.ok || !data.ok) {
        setSubmitError(data.error || 'Could not inspect server path.');
      }
    } catch {
      setSubmitError('Could not reach /api/runs/inspect-path.');
    } finally {
      setInspectingPath(false);
    }
  };

  const handleRegister = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    setSubmitResult(null);
    try {
      let resp: Response;
      const sendManualMeta =
        needsManualMeta || Boolean(manualTest.trim() || manualApp.trim() || manualRunId.trim());
      if (sourceMode === 'upload') {
        const fd = new FormData();
        fd.append('toolType', toolType);
        fd.append('replaceExisting', String(replaceExisting));
        if (labelFilterParam.trim()) {
          fd.append('labelFilterParam', labelFilterParam.trim());
        }
        if (sendManualMeta) {
          if (manualProject.trim()) fd.append('projectName', manualProject.trim());
          if (manualTest.trim()) fd.append('testName', manualTest.trim());
          if (manualApp.trim()) fd.append('appName', manualApp.trim());
          if (manualRunId.trim()) fd.append('runId', manualRunId.trim());
        }
        for (const f of selectedFiles) {
          fd.append('files', f, f.name);
        }
        resp = await fetch('/api/runs/register', { method: 'POST', body: fd });
      } else {
        resp = await fetch('/api/runs/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderPath: serverPath.trim(),
            toolType,
            replaceExisting,
            labelFilterParam: labelFilterParam.trim(),
            projectName: sendManualMeta ? manualProject.trim() || undefined : undefined,
            testName: sendManualMeta ? manualTest.trim() || undefined : undefined,
            appName: sendManualMeta ? manualApp.trim() || undefined : undefined,
            runId: sendManualMeta ? manualRunId.trim() || undefined : undefined,
          }),
        });
      }
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        setSubmitError(data.error || 'Registration failed.');
        return;
      }
      const res: RegisterSuccessResult = {
        runId: String(data.runId),
        sequenceNum: Number(data.sequenceNum || 0),
        projectName: String(data.projectName || ''),
        testName: String(data.testName || ''),
        apps: Array.isArray(data.apps) ? data.apps : [],
        totalSamples: Number(data.totalSamples || 0),
        peakVUs: Number(data.peakVUs || 0),
        p95Rt: Number(data.p95Rt || 0),
        elapsedMs: Number(data.elapsedMs || 0),
        replaced: replaceExisting,
        toolType: String(data.toolType || toolType),
      };
      setSubmitResult(res);
      setSelectedFiles([]);
      setPathPreview(null);
      setReplaceExisting(false);
      await onRunRegistered(res.runId);
    } catch {
      setSubmitError('Network error while registering run into DuckDB Vault.');
    } finally {
      setSubmitting(false);
    }
  };

  const sortedVaultRuns = useMemo(() => {
    return [...vaultRuns].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }, [vaultRuns]);

  return (
    <div className="space-y-4">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#1F2937] bg-[#111827] px-4 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-md border border-[#06B6D4]/35 bg-[#06B6D4]/15 text-[#22D3EE]">
            <UploadCloud className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-[#F9FAFB]">Register Performance Test Run</h2>
            <p className="text-[11px] text-[#9CA3AF]">
              Stream JMeter, NeoLoad, k6, LoadRunner, Gatling, Locust, or custom CSV results directly into{' '}
              <span className="metric-num text-[#22D3EE]">Performance_Vault.db</span> with native DuckDB ingestion.
            </p>
          </div>
        </div>
        <span className="metric-num rounded-full border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-[11px] text-[#9CA3AF]">
          {vaultRuns.length} registered {vaultRuns.length === 1 ? 'run' : 'runs'} in Vault
        </span>
      </div>

      {/* Main 2-Column Layout */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* LEFT PANE: Registration Form & Pre-Ingestion Preview */}
        <div className="space-y-4 lg:col-span-7">
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
            {/* Step 1: Tool Type + Source Mode */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  1. Load Test Tool / Source Profile
                </label>
                <select
                  value={toolType}
                  onChange={(e) => setToolType(e.target.value)}
                  className="w-full rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2 text-xs font-medium text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="auto">Auto-Detect from File Headers</option>
                  {toolOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                      {opt.id === defaultWorkspaceTool ? ' (Workspace Default)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  2. CSV Source
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSourceMode('upload');
                      setSubmitError(null);
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                      sourceMode === 'upload'
                        ? 'border-[#06B6D4] bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                    }`}
                  >
                    <UploadCloud className="h-3.5 w-3.5" />
                    Upload CSVs
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSourceMode('path');
                      setSubmitError(null);
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                      sourceMode === 'path'
                        ? 'border-[#06B6D4] bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                    }`}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Server Path
                  </button>
                </div>
              </div>
            </div>

            {/* Step 2: Dropzone OR Server Path Input */}
            {sourceMode === 'upload' ? (
              <div className="space-y-2">
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    if (e.dataTransfer?.files) {
                      addDroppedOrPickedFiles(e.dataTransfer.files);
                    }
                  }}
                  onClick={() => fileInputRef.current?.click()}
                  className={`cursor-pointer rounded-lg border-2 border-dashed px-4 py-7 text-center transition-colors ${
                    dragActive
                      ? 'border-[#06B6D4] bg-[#06B6D4]/10'
                      : 'border-[#374151] bg-[#0B0F19]/70 hover:border-[#06B6D4]/60 hover:bg-[#0B0F19]'
                  }`}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,.jtl,.tsv,.log,text/csv"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) {
                        addDroppedOrPickedFiles(e.target.files);
                        e.target.value = '';
                      }
                    }}
                  />
                  <UploadCloud className="mx-auto mb-2 h-7 w-7 text-[#06B6D4]" />
                  <p className="text-xs font-medium text-[#F9FAFB]">
                    Drag &amp; drop <span className="text-[#22D3EE]">.csv / .jtl / .tsv / .log</span> files here, or click to browse
                  </p>
                  <p className="mt-1 text-[11px] text-[#9CA3AF]">
                    Auto-fills metadata from 5-segment filenames, or lets you enter Project / Test / App / Build ID manually
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block text-[11px] font-medium text-[#9CA3AF]">
                  Server Folder Path or Single <code className="text-[#22D3EE]">.csv / .jtl / .tsv / .log</code> File Path
                </label>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    value={serverPath}
                    onChange={(e) => {
                      setServerPath(e.target.value);
                      setPathPreview(null);
                      setSubmitError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleInspectPath();
                      }
                    }}
                    placeholder="C:\Projects\Reports\perf-delta\RawResults\10009"
                    className="metric-num min-w-[240px] flex-1 rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleInspectPath}
                    disabled={inspectingPath || !serverPath.trim()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-3 py-2 text-xs font-medium text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-50"
                  >
                    {inspectingPath ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    Preview Path
                  </button>
                </div>
                <p className="text-[10.5px] text-[#6B7280]">
                  Zero-copy server ingestion: reads result files directly from disk into DuckDB without browser upload overhead.
                </p>
              </div>
            )}

            {/* Manual Run Metadata Fallback (auto-shown for non-5-segment filenames in both Upload and Server Path modes) */}
            {(needsManualMeta || manualRunId || manualTest) && (
              <div className="rounded-md border border-[#06B6D4]/35 bg-[#06B6D4]/5 p-3 space-y-2">
                <div className="text-[11px] font-semibold text-[#22D3EE]">
                  Manual Run Metadata {needsManualMeta ? '(Required for non-standard filename)' : '(Optional Override)'}
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <input
                    type="text"
                    value={manualProject}
                    onChange={(e) => setManualProject(e.target.value)}
                    placeholder="Project (e.g. ECAN)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={manualTest}
                    onChange={(e) => setManualTest(e.target.value)}
                    placeholder="Test Type (e.g. PeakLoad)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={manualApp}
                    onChange={(e) => setManualApp(e.target.value)}
                    placeholder="App Name (e.g. Checkout-API)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={manualRunId}
                    onChange={(e) => setManualRunId(e.target.value)}
                    placeholder="Build ID (e.g. 10010)"
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
              </div>
            )}

            {/* Pre-Ingestion Preview Card */}
            {activePreview && activePreview.files.length > 0 && (
              <div className="rounded-md border border-[#1F2937] bg-[#0B0F19] p-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] pb-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#F9FAFB]">
                    <FileSpreadsheet className="h-3.5 w-3.5 text-[#06B6D4]" />
                    Pre-Ingestion Preview
                    <span className="metric-num text-[11px] font-normal text-[#9CA3AF]">
                      ({activePreview.files.length} {activePreview.files.length === 1 ? 'file' : 'files'} · {fmtBytes(totalSizeBytes)})
                    </span>
                  </div>
                  {sourceMode === 'upload' && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedFiles([]);
                        setSubmitError(null);
                      }}
                      className="text-[11px] text-[#9CA3AF] hover:text-[#EF4444]"
                    >
                      Clear All
                    </button>
                  )}
                </div>

                {/* Extracted Metadata Grid */}
                {firstParsed && (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="rounded border border-[#1F2937] bg-[#111827] px-2.5 py-1.5">
                      <div className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">Project</div>
                      <div className="metric-num truncate text-xs font-semibold text-[#F9FAFB]">
                        {firstParsed.project_name}
                      </div>
                    </div>
                    <div className="rounded border border-[#1F2937] bg-[#111827] px-2.5 py-1.5">
                      <div className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">Test Type</div>
                      <div className="metric-num truncate text-xs font-semibold text-[#F9FAFB]">
                        {firstParsed.test_name}
                      </div>
                    </div>
                    <div className="rounded border border-[#1F2937] bg-[#111827] px-2.5 py-1.5">
                      <div className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">Build ID</div>
                      <div className="metric-num truncate text-xs font-semibold text-[#22D3EE]">
                        #{activePreview.uniqueRunIds.join(', #')}
                      </div>
                    </div>
                    <div className="rounded border border-[#1F2937] bg-[#111827] px-2.5 py-1.5">
                      <div className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">App(s)</div>
                      <div className="metric-num truncate text-xs font-semibold text-[#F9FAFB]">
                        {activePreview.uniqueApps.join(', ') || '—'}
                      </div>
                    </div>
                  </div>
                )}

                {/* Validation Alerts */}
                {hasMixedBuildIds && (
                  <div className="flex items-start gap-2 rounded-md border border-[#EF4444]/40 bg-[#EF4444]/10 px-3 py-2 text-xs text-[#FCA5A5]">
                    <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#EF4444]" />
                    <span>
                      Multiple Build IDs detected ({activePreview.uniqueRunIds.join(', ')}). All CSVs in a single registration must share the same Build ID.
                    </span>
                  </div>
                )}

                {isExistingEffectiveRun && (
                  <div className="flex items-start gap-2 rounded-md border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-3 py-2 text-xs text-[#FCD34D]">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F59E0B]" />
                    <span>
                      Run <strong className="metric-num">#{effectiveRunId}</strong> already exists in{' '}
                      <code className="text-[#FDE68A]">Performance_Vault.db</code>. Enable{' '}
                      <strong>Replace existing run</strong> below to overwrite it safely.
                    </span>
                  </div>
                )}

                {/* File List */}
                <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
                  {activePreview.files.map((f, idx) => (
                    <div
                      key={`${f.name}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded border border-[#1F2937] bg-[#111827]/70 px-2.5 py-1.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          {f.error ? (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-[#EF4444]" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#10B981]" />
                          )}
                          <span className="metric-num truncate font-medium text-[#F9FAFB]">{f.name}</span>
                        </div>
                        {f.error && <div className="mt-0.5 pl-5 text-[10.5px] text-[#FCA5A5]">{f.error}</div>}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="metric-num text-[10.5px] text-[#9CA3AF]">{fmtBytes(f.sizeBytes)}</span>
                        {sourceMode === 'upload' && (
                          <button
                            type="button"
                            onClick={() => setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))}
                            className="rounded p-0.5 text-[#9CA3AF] hover:bg-[#1F2937] hover:text-[#EF4444]"
                            title="Remove file"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Ingestion Options */}
            <div className="grid grid-cols-1 gap-3 border-t border-[#1F2937] pt-3 sm:grid-cols-2">
              <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={replaceExisting}
                  onChange={(e) => setReplaceExisting(e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 rounded border-[#374151] bg-[#111827] text-[#06B6D4] focus:ring-[#06B6D4]"
                />
                <div>
                  <div className="text-xs font-medium text-[#F9FAFB]">Replace existing run</div>
                  <div className="text-[10.5px] text-[#9CA3AF]">
                    Overwrite if the same Build ID is already in Vault
                  </div>
                </div>
              </label>

              <div className="rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2">
                <label className="block text-[10.5px] font-medium text-[#9CA3AF] mb-1">
                  Optional Label Prefix Filter (at ingest)
                </label>
                <input
                  type="text"
                  value={labelFilterParam}
                  onChange={(e) => setLabelFilterParam(e.target.value)}
                  placeholder="Leave blank for all labels (e.g. UJ)"
                  className="metric-num w-full bg-transparent text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:outline-none"
                />
              </div>
            </div>

            {/* Error Banner */}
            {submitError && (
              <div className="flex items-start gap-2 rounded-md border border-[#EF4444]/40 bg-[#EF4444]/10 px-3 py-2.5 text-xs text-[#FCA5A5]">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#EF4444]" />
                <span>{submitError}</span>
              </div>
            )}

            {/* Success Banner */}
            {submitResult && (
              <div className="rounded-md border border-[#10B981]/40 bg-[#10B981]/10 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#34D399]">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    Registered Run #{submitResult.runId} (Seq #{submitResult.sequenceNum})
                    {submitResult.replaced && (
                      <span className="rounded bg-[#10B981]/20 px-1.5 py-0.5 text-[10px] uppercase">
                        Replaced
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenRun(`vault-${submitResult.toolType || toolType}-${submitResult.runId}`)}
                    className="inline-flex items-center gap-1 rounded-md border border-[#10B981]/50 bg-[#10B981]/20 px-2.5 py-1 text-xs font-semibold text-[#34D399] hover:bg-[#10B981]/30"
                  >
                    Open Run in Overview
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                  <div>
                    <span className="text-[#9CA3AF]">Samples: </span>
                    <span className="metric-num font-semibold text-[#F9FAFB]">
                      {submitResult.totalSamples.toLocaleString()}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#9CA3AF]">Peak VUs: </span>
                    <span className="metric-num font-semibold text-[#F9FAFB]">
                      {submitResult.peakVUs.toLocaleString()}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#9CA3AF]">P95: </span>
                    <span className="metric-num font-semibold text-[#F59E0B]">
                      {Math.round(submitResult.p95Rt).toLocaleString()} ms
                    </span>
                  </div>
                  <div>
                    <span className="text-[#9CA3AF]">Ingested in: </span>
                    <span className="metric-num font-semibold text-[#22D3EE]">
                      {submitResult.elapsedMs} ms
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Action Footer */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-[11px] text-[#9CA3AF]">
                Automatically excludes <code className="text-[#D1D5DB]">bzm - Parallel Controller</code> &amp; builds all 6 <code className="text-[#D1D5DB]">agg_*</code> tables.
              </span>
              <button
                type="button"
                onClick={handleRegister}
                disabled={!canSubmit}
                className="inline-flex items-center gap-2 rounded-md border border-[#06B6D4] bg-[#06B6D4] px-4 py-2 text-xs font-semibold text-[#0B0F19] hover:bg-[#22D3EE] disabled:cursor-not-allowed disabled:opacity-45 transition-colors"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Ingesting into DuckDB...
                  </>
                ) : (
                  <>
                    {replaceExisting ? <RefreshCw className="h-3.5 w-3.5" /> : <UploadCloud className="h-3.5 w-3.5" />}
                    {replaceExisting ? 'Replace & Register Run' : 'Register Run into Vault'}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* RIGHT PANE: Naming Guide & Recent Vault Runs */}
        <div className="space-y-4 lg:col-span-5">
          {/* Naming Convention Card */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              <Info className="h-3.5 w-3.5 text-[#06B6D4]" />
              Required CSV Naming Convention
            </div>
            <div className="rounded-md border border-[#1F2937] bg-[#0B0F19] px-3 py-2 metric-num text-[11px] text-[#22D3EE]">
              &lt;ProjectName&gt;_&lt;TestType&gt;_&lt;AppName&gt;_&lt;BuildId&gt;_&lt;Timestamp&gt;.csv
            </div>
            <p className="text-[11px] text-[#9CA3AF]">
              Example:{' '}
              <code className="metric-num text-[#D1D5DB]">ECAN_PeakLoad_ECan-UAT_10009_20261203.csv</code>
            </p>
            <div className="flex items-center gap-2 rounded-md border border-[#1F2937] bg-[#0B0F19]/60 px-2.5 py-2 text-[11px] text-[#9CA3AF]">
              <Terminal className="h-3.5 w-3.5 shrink-0 text-[#06B6D4]" />
              <span>
                CLI equivalent: <code className="metric-num text-[#F9FAFB]">.\register.ps1</code> (supports folders &amp; single CSVs)
              </span>
            </div>
          </div>

          {/* Registered Vault Runs Card */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <Database className="h-3.5 w-3.5 text-[#06B6D4]" />
                Registered Runs in Vault
              </h3>
              <span className="metric-num text-[11px] text-[#9CA3AF]">{sortedVaultRuns.length} total</span>
            </div>
            <div className="max-h-[380px] overflow-y-auto divide-y divide-[#1F2937]/70">
              {sortedVaultRuns.map((r) => {
                const rawId = extractRawBuildId(r.id);
                return (
                  <div
                    key={r.id}
                    className="flex items-center justify-between gap-2 px-3.5 py-2.5 hover:bg-[#1F2937]/40 transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="metric-num rounded border border-[#06B6D4]/35 bg-[#06B6D4]/10 px-1.5 py-0.5 text-[10px] font-semibold text-[#22D3EE]">
                          #{rawId}
                        </span>
                        <span className="truncate text-xs font-medium text-[#F9FAFB]">
                          {r.name.replace(/^\[Vault\]\s*/i, '')}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2.5 metric-num text-[10.5px] text-[#9CA3AF]">
                        <span>{r.startedAt ? r.startedAt.slice(0, 10) : '—'}</span>
                        <span>{r.summary.totalRequests.toLocaleString()} reqs</span>
                        <span className="text-[#F59E0B]">
                          P95 {Math.round(r.summary.p95ResponseTimeMs).toLocaleString()} ms
                        </span>
                        <span className={r.summary.errorRatePct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]'}>
                          {r.summary.errorRatePct.toFixed(2)}% err
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenRun(r.id)}
                      className="shrink-0 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] transition-colors"
                    >
                      View
                    </button>
                  </div>
                );
              })}
              {sortedVaultRuns.length === 0 && (
                <div className="px-4 py-8 text-center text-xs text-[#9CA3AF]">
                  No runs registered in DuckDB Vault yet. Upload a CSV or enter a folder path on the left to get started.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
