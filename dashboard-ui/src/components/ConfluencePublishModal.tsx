import React, { useEffect, useState } from 'react';
import {
  Check,
  ClipboardCopy,
  Download,
  ExternalLink,
  FileCode2,
  Loader2,
  Send,
  Settings,
  X,
} from 'lucide-react';
import type { EndpointMetric, PerformanceTestRun } from '../types/performance';
import {
  buildConfluenceStorageXhtml,
  buildDefaultConfluencePageTitle,
  captureActiveViewChartAttachments,
  ConfluenceAttachmentPayload,
  copyReportForConfluence,
  downloadConfluenceStorageXml,
} from '../utils/confluenceExport';
import { buildTransactionBreakdownXlsxBytes, ExcelBaselineLookup } from '../utils/excelExport';
import { generateStaticHtmlString, StaticHtmlAiSummary } from '../utils/staticHtmlExport';

interface ConfluenceSettingsSummary {
  deploymentType: 'cloud' | 'datacenter';
  authType: 'basic' | 'pat';
  baseUrl: string;
  email: string;
  defaultSpaceKey: string;
  defaultParentPageId: string;
  attachOfflineHtml: boolean;
  attachExcel: boolean;
  updateIfExists: boolean;
  hasToken: boolean;
}

interface ConfluencePublishModalProps {
  isOpen: boolean;
  onClose: () => void;
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  selectedApp: string;
  isAdmin: boolean;
  offlineMode?: boolean;
  theme: 'dark' | 'light';
  savedAiSummary?: StaticHtmlAiSummary | null;
  buildShareUrl: () => string;
  onOpenSettings?: () => void;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  return uint8ToBase64(bytes);
}

export const ConfluencePublishModal: React.FC<ConfluencePublishModalProps> = ({
  isOpen,
  onClose,
  run,
  baselineRuns,
  selectedApp,
  isAdmin,
  offlineMode = false,
  theme,
  savedAiSummary,
  buildShareUrl,
  onOpenSettings,
}) => {
  const [title, setTitle] = useState('');
  const [spaceKey, setSpaceKey] = useState('');
  const [parentPageId, setParentPageId] = useState('');
  const [existingPageId, setExistingPageId] = useState('');
  const [updateIfExists, setUpdateIfExists] = useState(true);
  const [embedCharts, setEmbedCharts] = useState(true);
  const [attachHtml, setAttachHtml] = useState(true);
  const [attachExcel, setAttachExcel] = useState(true);

  const [cfgLoaded, setCfgLoaded] = useState(false);
  const [confCfg, setConfCfg] = useState<ConfluenceSettingsSummary | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishResult, setPublishResult] = useState<{
    action: string;
    pageId: string;
    pageUrl: string;
    version: number;
    attachmentsUploaded: number;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setTitle(buildDefaultConfluencePageTitle(run, baselineRuns, selectedApp));
    setPublishError(null);
    setPublishResult(null);
    setCopyState('idle');

    if (isAdmin && !offlineMode) {
      fetch('/api/settings')
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          const c = data?.settings?.confluence as ConfluenceSettingsSummary | undefined;
          if (c) {
            setConfCfg(c);
            setSpaceKey(c.defaultSpaceKey || '');
            setParentPageId(c.defaultParentPageId || '');
            setAttachHtml(c.attachOfflineHtml !== false);
            setAttachExcel(c.attachExcel !== false);
            setUpdateIfExists(c.updateIfExists !== false);
          }
          setCfgLoaded(true);
        })
        .catch(() => setCfgLoaded(true));
    } else {
      setCfgLoaded(true);
    }
  }, [isOpen, run.id, selectedApp, isAdmin, offlineMode]);

  if (!isOpen) return null;

  const shareUrl = !offlineMode ? buildShareUrl() : undefined;

  const handleCopyForConfluence = async () => {
    const res = await copyReportForConfluence({
      run,
      baselineRuns,
      selectedApp,
      shareUrl,
      savedAiSummary,
    });
    setCopyState(res);
    window.setTimeout(() => setCopyState('idle'), 2200);
  };

  const handleDownloadXhtml = () => {
    const xhtml = buildConfluenceStorageXhtml({
      run,
      baselineRuns,
      selectedApp,
      shareUrl,
      savedAiSummary,
    });
    downloadConfluenceStorageXml(title || run.name, xhtml);
  };

  const handlePublish = async () => {
    setPublishing(true);
    setPublishError(null);
    setPublishResult(null);
    try {
      const chartAttachments = embedCharts ? await captureActiveViewChartAttachments(theme) : [];
      const attachments: ConfluenceAttachmentPayload[] = chartAttachments.map((c) => ({
        filename: c.filename,
        contentType: c.contentType,
        base64: c.base64,
        comment: `Perf-Delta chart: ${c.title}`,
      }));
      const attachedFileNames: string[] = [];
      const cleanId = run.id.replace(/^vault-[a-z0-9_]+-/i, '').replace(/[^a-z0-9_-]+/gi, '_');

      if (attachExcel) {
        const baseLookups: ExcelBaselineLookup[] = baselineRuns.map((b) => {
          const epMap = new Map<string, EndpointMetric>();
          for (const ep of b.endpoints) epMap.set(ep.endpoint, ep);
          return {
            run: b,
            tag: `#${b.id.replace(/^vault-[a-z0-9_]+-/i, '')}`,
            epMap,
          };
        });
        const xlsxBytes = buildTransactionBreakdownXlsxBytes({
          run,
          endpoints: run.endpoints,
          totalEndpointsCount: run.endpoints.length,
          baseLookups,
          rtEnabled: run.sla.rtEnabled !== false,
          errEnabled: run.sla.errorEnabled !== false,
          errorRateSlaPct: run.sla.errorRatePct,
        });
        const xlsxName = `Perf-Delta_Transactions_${cleanId}.xlsx`;
        attachedFileNames.push(xlsxName);
        attachments.push({
          filename: xlsxName,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          base64: uint8ToBase64(xlsxBytes),
          comment: 'Formatted Transaction Breakdown (.xlsx)',
        });
      }

      if (attachHtml) {
        const htmlStr = generateStaticHtmlString({
          run,
          baselineRun: baselineRuns[0] || null,
          baselineRuns,
          scopeLabel: selectedApp,
          visibleSeries: run.timeSeries || [],
          aiSummary: savedAiSummary || undefined,
          theme,
        });
        const htmlName = `Perf-Delta_Report_${cleanId}.html`;
        attachedFileNames.push(htmlName);
        attachments.push({
          filename: htmlName,
          contentType: 'text/html;charset=utf-8',
          base64: utf8ToBase64(htmlStr),
          comment: 'Interactive Offline HTML Report',
        });
      }

      const storageXhtml = buildConfluenceStorageXhtml({
        run,
        baselineRuns,
        selectedApp,
        shareUrl,
        savedAiSummary,
        chartAttachments,
        attachedFiles: attachedFileNames,
      });

      const resp = await fetch('/api/confluence/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          spaceKey,
          parentPageId,
          existingPageId,
          updateIfExists,
          storageXhtml,
          attachments,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Failed to publish page to Confluence.');
      }
      setPublishResult(data);
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to publish to Confluence.');
    } finally {
      setPublishing(false);
    }
  };

  const isConfigured = Boolean(confCfg?.baseUrl && confCfg?.hasToken);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Export or Publish to Confluence"
    >
      <div className="w-full max-w-2xl rounded-xl border border-[#1F2937] bg-[#111827] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#1F2937] px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-[#F9FAFB]">Export / Publish to Confluence</h2>
            <p className="text-[11px] text-[#9CA3AF]">
              Native Confluence tables, status lozenges, Executive Summary, charts &amp; attachments
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[#9CA3AF] hover:bg-[#1F2937] hover:text-[#F9FAFB]"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5 max-h-[82vh] overflow-y-auto">
          {/* Zero-API Quick Actions (Available to everyone) */}
          <div className="rounded-lg border border-[#1F2937] bg-[#0B0F19] p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-[#F9FAFB]">
                Zero-API Quick Export (Paste Directly Into Confluence Editor)
              </span>
              <span className="text-[10.5px] text-[#9CA3AF]">No API token required</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleCopyForConfluence}
                className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                  copyState === 'copied'
                    ? 'border-[#10B981]/60 bg-[#10B981]/15 text-[#34D399]'
                    : 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE] hover:bg-[#06B6D4]/25'
                }`}
              >
                {copyState === 'copied' ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    Copied! Paste in Confluence (Ctrl+V)
                  </>
                ) : (
                  <>
                    <ClipboardCopy className="h-3.5 w-3.5" />
                    Copy for Confluence
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleDownloadXhtml}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#1F2937] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
              >
                <Download className="h-3.5 w-3.5" />
                Download Storage XML (.xhtml)
              </button>
            </div>
          </div>

          {/* Direct Publish to Confluence REST API (Admin-only, Live Server) */}
          {!offlineMode && isAdmin && (
            <div className="rounded-lg border border-[#1F2937] bg-[#0B0F19] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FileCode2 className="h-4 w-4 text-[#22D3EE]" />
                  <span className="text-xs font-semibold text-[#F9FAFB]">
                    Direct Publish as Confluence Sub-Page (Admin)
                  </span>
                </div>
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                    className="inline-flex items-center gap-1 rounded border border-[#1F2937] px-2 py-0.5 text-[11px] text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                  >
                    <Settings className="h-3 w-3" />
                    Confluence Settings
                  </button>
                )}
              </div>

              {cfgLoaded && !isConfigured && (
                <div className="rounded-md border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-3 py-2 text-[11.5px] text-[#FCD34D]">
                  Confluence API is not configured yet. Open <strong>Settings → Confluence</strong>, paste your
                  Performance Report page URL, and add your Atlassian API Token.
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">
                    Sub-Page Title
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">
                    Space Key
                  </label>
                  <input
                    type="text"
                    value={spaceKey}
                    onChange={(e) => setSpaceKey(e.target.value)}
                    placeholder="~712020..."
                    className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] font-mono focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">
                    Parent Page ID
                  </label>
                  <input
                    type="text"
                    value={parentPageId}
                    onChange={(e) => setParentPageId(e.target.value)}
                    placeholder="360449"
                    className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] font-mono focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">
                    Update Specific Page ID <span className="text-[#6B7280]">(optional — leave blank to create new or match title)</span>
                  </label>
                  <input
                    type="text"
                    value={existingPageId}
                    onChange={(e) => setExistingPageId(e.target.value)}
                    placeholder="Optional existing page ID"
                    className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] font-mono focus:border-[#06B6D4] focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2 text-[11.5px] text-[#D1D5DB]">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={embedCharts}
                    onChange={(e) => setEmbedCharts(e.target.checked)}
                    className="rounded border-[#374151] bg-[#111827] text-[#06B6D4]"
                  />
                  Embed visible Telemetry Charts (PNG)
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={attachExcel}
                    onChange={(e) => setAttachExcel(e.target.checked)}
                    className="rounded border-[#374151] bg-[#111827] text-[#06B6D4]"
                  />
                  Attach formatted Excel (.xlsx)
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={attachHtml}
                    onChange={(e) => setAttachHtml(e.target.checked)}
                    className="rounded border-[#374151] bg-[#111827] text-[#06B6D4]"
                  />
                  Attach interactive Offline HTML
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={updateIfExists}
                    onChange={(e) => setUpdateIfExists(e.target.checked)}
                    className="rounded border-[#374151] bg-[#111827] text-[#06B6D4]"
                  />
                  Update if sub-page title exists
                </label>
              </div>

              {publishError && (
                <div className="rounded-md border border-[#EF4444]/40 bg-[#EF4444]/10 px-3 py-2 text-xs text-[#FCA5A5]">
                  {publishError}
                </div>
              )}

              {publishResult && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#10B981]/50 bg-[#10B981]/10 px-3 py-2.5 text-xs text-[#34D399]">
                  <span>
                    Page <strong>{publishResult.action}</strong> (v{publishResult.version},{' '}
                    {publishResult.attachmentsUploaded} attachment{publishResult.attachmentsUploaded === 1 ? '' : 's'})
                  </span>
                  <a
                    href={publishResult.pageUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-semibold underline hover:text-[#6EE7B7]"
                  >
                    Open in Confluence
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              )}

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  disabled={publishing || !isConfigured || !title.trim() || !spaceKey.trim()}
                  onClick={handlePublish}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#06B6D4] px-4 py-1.5 text-xs font-semibold text-[#0B0F19] hover:bg-[#22D3EE] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {publishing ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Publishing to Confluence...
                    </>
                  ) : (
                    <>
                      <Send className="h-3.5 w-3.5" />
                      Publish Sub-Page to Confluence
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {!offlineMode && !isAdmin && (
            <p className="text-[11px] text-[#9CA3AF]">
              Tip: Sign in as <strong>Admin</strong> to publish sub-pages directly to Confluence with embedded chart
              PNGs and attachments via REST API.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
