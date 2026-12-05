import React, { useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';

export interface ToolSourceProfile {
  id: string;
  name: string;
  builtIn?: boolean;
  parserMode: 'wide-csv' | 'k6-csv' | 'gatling-log';
  latencyUnit: 'ms' | 's';
  delimiter: 'auto' | ',' | '\t' | ';';
  fileExtensions: string[];
  description: string;
  mapping: Record<string, string>;
}

export interface CanonicalFieldDef {
  key: string;
  label: string;
  required?: boolean;
  hint?: string;
}

export interface SourcesSettings {
  defaultToolType: string;
  profiles: ToolSourceProfile[];
  canonicalFields?: CanonicalFieldDef[];
}

interface DataSourcesSettingsPanelProps {
  sources: SourcesSettings;
  onChange: (next: SourcesSettings) => void;
}

const DEFAULT_CANONICAL_FIELDS: CanonicalFieldDef[] = [
  { key: 'timestamp', label: 'Timestamp', required: true, hint: 'Epoch ms/s or ISO datetime' },
  { key: 'elapsed', label: 'Response Time', required: true, hint: 'Total duration (ms or s)' },
  { key: 'label', label: 'Transaction / Label', required: true, hint: 'Transaction or request name' },
  { key: 'success', label: 'Success / Status Flag', hint: 'true/false, Pass/Fail, OK/KO, 1/0' },
  { key: 'responseCode', label: 'HTTP Status Code', hint: 'e.g. 200, 502, 404' },
  { key: 'responseMessage', label: 'Response Message', hint: 'e.g. OK, Bad Gateway' },
  { key: 'threadName', label: 'Thread / VU Name', hint: 'Virtual user / thread ID' },
  { key: 'userPath', label: 'Scenario / User Path', hint: 'Scenario, group, or user path' },
  { key: 'allThreads', label: 'Active VUs', hint: 'Concurrent virtual users' },
  { key: 'Latency', label: 'Server Latency (TTFB)', hint: 'Time to first byte' },
  { key: 'Connect', label: 'Connect Time', hint: 'TCP/TLS handshake time' },
  { key: 'bytes', label: 'Bytes Received', hint: 'Response size (bytes)' },
  { key: 'sentBytes', label: 'Bytes Sent', hint: 'Request size (bytes)' },
  { key: 'URL', label: 'Request URL', hint: 'Target endpoint URL' },
  { key: 'failureMessage', label: 'Failure Message', hint: 'Assertion or error message' },
];

export const DataSourcesSettingsPanel: React.FC<DataSourcesSettingsPanelProps> = ({
  sources,
  onChange,
}) => {
  const profiles = sources.profiles || [];
  const fields =
    sources.canonicalFields && sources.canonicalFields.length > 0
      ? sources.canonicalFields
      : DEFAULT_CANONICAL_FIELDS;

  const [selectedId, setSelectedId] = useState<string>(
    sources.defaultToolType || profiles[0]?.id || 'jmeter'
  );
  const [newName, setNewName] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectErr, setInspectErr] = useState<string | null>(null);
  const [inspectResult, setInspectResult] = useState<{
    fileName: string;
    headers: string[];
    sampleRows: Record<string, string>[];
    detectedDelimiter: string;
    detectedProfileId: string;
    confidence: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === selectedId) || profiles[0] || null,
    [profiles, selectedId]
  );

  const updateProfile = (id: string, patch: Partial<ToolSourceProfile>) => {
    onChange({
      ...sources,
      profiles: profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });
  };

  const updateMappingField = (id: string, fieldKey: string, colName: string) => {
    const target = profiles.find((p) => p.id === id);
    if (!target) return;
    const nextMap = { ...target.mapping };
    if (colName.trim()) nextMap[fieldKey] = colName.trim();
    else delete nextMap[fieldKey];
    updateProfile(id, { mapping: nextMap });
  };

  const handleAddCustomProfile = (e: React.FormEvent) => {
    e.preventDefault();
    setAddErr(null);
    const trimmed = newName.trim();
    if (!trimmed) {
      setAddErr('Please enter a profile name.');
      return;
    }
    const slug = trimmed
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32);
    if (!slug) {
      setAddErr('Profile name must contain at least one letter or digit.');
      return;
    }
    if (profiles.some((p) => p.id === slug)) {
      setAddErr(`A profile with id "${slug}" already exists.`);
      return;
    }
    const created: ToolSourceProfile = {
      id: slug,
      name: trimmed,
      builtIn: false,
      parserMode: 'wide-csv',
      latencyUnit: 'ms',
      delimiter: 'auto',
      fileExtensions: ['.csv'],
      description: 'Custom CSV performance result profile',
      mapping: {
        timestamp: 'timestamp',
        elapsed: 'elapsed',
        label: 'label',
        success: 'success',
      },
    };
    onChange({ ...sources, profiles: [...profiles, created] });
    setSelectedId(slug);
    setNewName('');
  };

  const handleResetBuiltIn = (id: string) => {
    const defaults: Record<string, Partial<ToolSourceProfile>> = {
      jmeter: {
        name: 'Apache JMeter',
        parserMode: 'wide-csv',
        latencyUnit: 'ms',
        delimiter: 'auto',
        fileExtensions: ['.csv', '.jtl'],
        mapping: {
          timestamp: 'timeStamp', elapsed: 'elapsed', label: 'label', responseCode: 'responseCode',
          responseMessage: 'responseMessage', threadName: 'threadName', dataType: 'dataType',
          success: 'success', failureMessage: 'failureMessage', bytes: 'bytes', sentBytes: 'sentBytes',
          grpThreads: 'grpThreads', allThreads: 'allThreads', URL: 'URL', Latency: 'Latency',
          IdleTime: 'IdleTime', Connect: 'Connect',
        },
      },
      neoload: {
        name: 'Tricentis NeoLoad',
        parserMode: 'wide-csv',
        latencyUnit: 'ms',
        delimiter: 'auto',
        fileExtensions: ['.csv'],
        mapping: {
          timestamp: 'Time', elapsed: 'Response time', label: 'Element', success: 'Success',
          threadName: 'Virtual User ID', userPath: 'User Path', population: 'Population',
          responseCode: 'Response code', URL: 'URL',
        },
      },
      k6: {
        name: 'Grafana k6',
        parserMode: 'k6-csv',
        latencyUnit: 'ms',
        delimiter: ',',
        fileExtensions: ['.csv'],
        mapping: {
          timestamp: 'timestamp', elapsed: 'metric_value', label: 'name', success: 'expected_response',
          responseCode: 'status', userPath: 'scenario', URL: 'url', failureMessage: 'error',
        },
      },
      loadrunner: {
        name: 'OpenText LoadRunner',
        parserMode: 'wide-csv',
        latencyUnit: 's',
        delimiter: 'auto',
        fileExtensions: ['.csv'],
        mapping: {
          timestamp: 'Time', elapsed: 'Response Time', label: 'Transaction Name', success: 'Status',
          threadName: 'Vuser ID', userPath: 'Script Name', responseCode: 'HTTP Status', bytes: 'Bytes Received',
        },
      },
      gatling: {
        name: 'Gatling',
        parserMode: 'gatling-log',
        latencyUnit: 'ms',
        delimiter: '\t',
        fileExtensions: ['.log', '.tsv', '.csv'],
        mapping: {
          timestamp: 'startTimestamp', elapsed: 'endTimestamp', label: 'requestName',
          success: 'status', userPath: 'group', failureMessage: 'errorMessage',
        },
      },
      locust: {
        name: 'Locust',
        parserMode: 'wide-csv',
        latencyUnit: 'ms',
        delimiter: ',',
        fileExtensions: ['.csv'],
        mapping: {
          timestamp: 'timestamp', elapsed: 'response_time', label: 'name', success: 'success',
          responseCode: 'status_code', bytes: 'response_length', allThreads: 'user_count',
          userPath: 'method', failureMessage: 'exception',
        },
      },
    };
    const preset = defaults[id];
    if (preset) updateProfile(id, preset);
  };

  const handleDeleteProfile = (id: string) => {
    const next = profiles.filter((p) => p.id !== id);
    const nextDefault =
      sources.defaultToolType === id ? next[0]?.id || 'jmeter' : sources.defaultToolType;
    onChange({ ...sources, defaultToolType: nextDefault, profiles: next });
    if (selectedId === id) setSelectedId(next[0]?.id || 'jmeter');
  };

  const handleInspectFile = async (file: File) => {
    setInspecting(true);
    setInspectErr(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/sources/inspect', { method: 'POST', body: fd });
      const rawText = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 140) || 'Unexpected non-JSON response'}`);
      }
      if (!res.ok || !data.ok) throw new Error(String(data.error || `HTTP ${res.status}`));
      setInspectResult({
        fileName: String(data.fileName || file.name),
        headers: Array.isArray(data.headers) ? (data.headers as string[]) : [],
        sampleRows: Array.isArray(data.sampleRows) ? (data.sampleRows as Array<Record<string, string>>) : [],
        detectedDelimiter: String(data.detectedDelimiter || ','),
        detectedProfileId: String(data.detectedProfileId || 'jmeter'),
        confidence: (data.confidence === 'high' || data.confidence === 'medium' ? data.confidence : 'low'),
      });
    } catch (err: unknown) {
      setInspectErr(err instanceof Error ? err.message : 'Failed to inspect sample file.');
    } finally {
      setInspecting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Default Workspace Tool & Sample Inspector */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-3">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              Default Workspace Tool Source
            </h3>
            <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
              Pre-selected in <strong className="text-[#D1D5DB]">Register Run</strong> and CLI ingestion (saved to{' '}
              <code>config.yaml → tool_type</code>).
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {profiles.map((p) => {
              const isDef = sources.defaultToolType === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onChange({ ...sources, defaultToolType: p.id })}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    isDef
                      ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                  }`}
                >
                  {isDef && <CheckCircle2 className="h-3.5 w-3.5 text-[#22D3EE]" />}
                  <span>{p.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Inspect Sample File */}
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Inspect Sample File & Auto-Detect
              </h3>
              <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
                Pick any <code>.csv</code>, <code>.jtl</code>, <code>.tsv</code>, or <code>.log</code> sample to
                auto-detect the tool and populate column-mapping dropdowns.
              </p>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.jtl,.tsv,.log"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleInspectFile(f);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              disabled={inspecting}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#06B6D4]/50 bg-[#06B6D4]/15 px-2.5 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-50"
            >
              {inspecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              <span>Inspect File</span>
            </button>
          </div>

          {inspectErr && (
            <div className="rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2.5 py-1.5 text-[11px] text-[#FCA5A5]">
              {inspectErr}
            </div>
          )}

          {inspectResult && (
            <div className="rounded border border-[#1F2937] bg-[#0B0F19] p-2.5 space-y-2 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[#D1D5DB]">
                  <FileSpreadsheet className="h-3.5 w-3.5 text-[#22D3EE]" />
                  <strong className="truncate max-w-[200px]">{inspectResult.fileName}</strong>
                  <span className="text-[#9CA3AF]">({inspectResult.headers.length} columns)</span>
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedId(inspectResult.detectedProfileId)}
                  className="inline-flex items-center gap-1 rounded border border-[#10B981]/40 bg-[#10B981]/15 px-2 py-0.5 text-[10.5px] font-semibold text-[#34D399]"
                >
                  <Sparkles className="h-3 w-3" />
                  Detected: {profiles.find((p) => p.id === inspectResult.detectedProfileId)?.name || inspectResult.detectedProfileId} ({inspectResult.confidence})
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {inspectResult.headers.slice(0, 14).map((h) => (
                  <span
                    key={h}
                    className="rounded border border-[#1F2937] bg-[#111827] px-1.5 py-0.5 font-mono text-[10px] text-[#9CA3AF]"
                  >
                    {h}
                  </span>
                ))}
                {inspectResult.headers.length > 14 && (
                  <span className="text-[10px] text-[#6B7280]">+{inspectResult.headers.length - 14} more</span>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Profiles Master-Detail Editor */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_1fr]">
        {/* Left List */}
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3 space-y-2.5">
          <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
            Tool Profiles ({profiles.length})
          </div>
          <div className="space-y-1">
            {profiles.map((p) => {
              const active = activeProfile?.id === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedId(p.id)}
                  className={`flex w-full items-center justify-between rounded border px-2.5 py-2 text-left text-xs transition-colors ${
                    active
                      ? 'border-[#06B6D4]/55 bg-[#06B6D4]/15 text-[#F9FAFB]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold">{p.name}</div>
                    <div className="text-[10px] text-[#6B7280]">
                      {p.parserMode} · {p.latencyUnit}
                    </div>
                  </div>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[9.5px] font-semibold uppercase ${
                      p.builtIn
                        ? 'bg-[#1F2937] text-[#9CA3AF]'
                        : 'bg-[#A855F7]/20 text-[#C084FC]'
                    }`}
                  >
                    {p.builtIn ? 'Built-in' : 'Custom'}
                  </span>
                </button>
              );
            })}
          </div>

          <form onSubmit={handleAddCustomProfile} className="border-t border-[#1F2937] pt-2.5 space-y-1.5">
            <input
              type="text"
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                if (addErr) setAddErr(null);
              }}
              placeholder="New custom profile (e.g. Artillery)"
              className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
            />
            {addErr && <p className="text-[10.5px] text-[#FCA5A5]">{addErr}</p>}
            <button
              type="submit"
              disabled={!newName.trim()}
              className="inline-flex w-full items-center justify-center gap-1 rounded border border-[#06B6D4]/45 bg-[#06B6D4]/15 px-2.5 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Custom Profile
            </button>
          </form>
        </div>

        {/* Right Editor */}
        {activeProfile && (
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                    {activeProfile.name}
                  </h3>
                  <span className="font-mono text-[10px] text-[#6B7280]">id: {activeProfile.id}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-[#9CA3AF]">{activeProfile.description}</p>
              </div>
              {activeProfile.builtIn ? (
                <button
                  type="button"
                  onClick={() => handleResetBuiltIn(activeProfile.id)}
                  className="inline-flex items-center gap-1 rounded border border-[#374151] bg-[#0B0F19] px-2.5 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4] hover:text-[#22D3EE]"
                >
                  Reset to Defaults
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleDeleteProfile(activeProfile.id)}
                  className="inline-flex items-center gap-1 rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2.5 py-1 text-[11px] font-medium text-[#FCA5A5] hover:bg-[#EF4444]/20"
                >
                  <Trash2 className="h-3 w-3" />
                  Delete Profile
                </button>
              )}
            </div>

            {!activeProfile.builtIn && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">Description</label>
                  <input
                    type="text"
                    value={activeProfile.description || ''}
                    onChange={(e) => updateProfile(activeProfile.id, { description: e.target.value })}
                    placeholder="Short description of this tool's CSV format"
                    className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">File Extensions (comma-separated)</label>
                  <input
                    type="text"
                    value={(activeProfile.fileExtensions || ['.csv']).join(', ')}
                    onChange={(e) =>
                      updateProfile(activeProfile.id, {
                        fileExtensions: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder=".csv, .tsv"
                    className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 font-mono text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
              </div>
            )}

            {/* Parser Settings */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">Display Name</label>
                <input
                  type="text"
                  value={activeProfile.name}
                  onChange={(e) => updateProfile(activeProfile.id, { name: e.target.value })}
                  className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">Parser Mode</label>
                <select
                  value={activeProfile.parserMode}
                  onChange={(e) =>
                    updateProfile(activeProfile.id, {
                      parserMode: e.target.value as ToolSourceProfile['parserMode'],
                    })
                  }
                  className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="wide-csv">Wide CSV (1 row = 1 tx)</option>
                  <option value="k6-csv">Grafana k6 Long CSV</option>
                  <option value="gatling-log">Gatling simulation.log (TSV)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">Latency Unit</label>
                <select
                  value={activeProfile.latencyUnit}
                  onChange={(e) =>
                    updateProfile(activeProfile.id, {
                      latencyUnit: e.target.value === 's' ? 's' : 'ms',
                    })
                  }
                  className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="ms">Milliseconds (ms)</option>
                  <option value="s">Seconds (auto × 1,000 → ms)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#9CA3AF] mb-1">Delimiter</label>
                <select
                  value={activeProfile.delimiter}
                  onChange={(e) =>
                    updateProfile(activeProfile.id, {
                      delimiter: e.target.value as ToolSourceProfile['delimiter'],
                    })
                  }
                  className="w-full rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                >
                  <option value="auto">Auto-detect</option>
                  <option value=",">Comma (,)</option>
                  <option value={'\t'}>Tab (\t)</option>
                  <option value=";">Semicolon (;)</option>
                </select>
              </div>
            </div>

            {/* Canonical Column Mapping Grid */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Column Mappings (Source CSV Header → Perf-Delta Field)
                </span>
                {inspectResult && inspectResult.headers.length > 0 && (
                  <span className="text-[10px] text-[#34D399]">
                    Autocomplete loaded from {inspectResult.fileName}
                  </span>
                )}
              </div>

              <datalist id="inspected-csv-headers">
                {(inspectResult?.headers || []).map((h) => (
                  <option key={h} value={h} />
                ))}
              </datalist>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {fields.map((f) => (
                  <div
                    key={f.key}
                    className="rounded border border-[#1F2937]/80 bg-[#0B0F19]/50 p-2 space-y-1"
                  >
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="font-medium text-[#D1D5DB]">
                        {f.label}
                        {f.required && <span className="ml-1 text-[#EF4444]">*</span>}
                      </span>
                      <span className="font-mono text-[9.5px] text-[#6B7280]">{f.key}</span>
                    </div>
                    <input
                      type="text"
                      list="inspected-csv-headers"
                      value={activeProfile.mapping?.[f.key] || ''}
                      onChange={(e) => updateMappingField(activeProfile.id, f.key, e.target.value)}
                      placeholder={f.hint || 'CSV column name'}
                      className="w-full rounded border border-[#1F2937] bg-[#111827] px-2 py-1 font-mono text-[11px] text-[#F9FAFB] placeholder-[#4B5563] focus:border-[#06B6D4] focus:outline-none"
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
