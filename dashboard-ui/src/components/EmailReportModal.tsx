import React, { useEffect, useState } from 'react';
import {
  Check,
  ClipboardCopy,
  Download,
  Loader2,
  Mail,
  Send,
  Settings,
  X,
} from 'lucide-react';
import type { EndpointMetric, PerformanceTestRun } from '../types/performance';
import { captureActiveViewChartAttachments } from '../utils/confluenceExport';
import {
  buildDefaultEmailSubject,
  buildEmailHtmlBody,
  buildEmlFileString,
  copyEmailHtmlToClipboard,
  downloadEmlDraft,
  EmailAttachmentPayload,
  EmailChartAttachment,
} from '../utils/emailExport';
import { buildTransactionBreakdownXlsxBytes, ExcelBaselineLookup } from '../utils/excelExport';
import { generateStaticHtmlString, StaticHtmlAiSummary } from '../utils/staticHtmlExport';

interface EmailSettingsSummary {
  host: string;
  port: number;
  secure: 'starttls' | 'ssl' | 'none';
  user: string;
  from: string;
  defaultTo: string;
  defaultCc: string;
  attachOfflineHtml: boolean;
  attachExcel: boolean;
  hasPassword: boolean;
}

interface EmailReportModalProps {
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
  return uint8ToBase64(new TextEncoder().encode(str));
}

export const EmailReportModal: React.FC<EmailReportModalProps> = ({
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
  const [subject, setSubject] = useState('');
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [embedCharts, setEmbedCharts] = useState(true);
  const [attachExcel, setAttachExcel] = useState(true);
  const [attachHtml, setAttachHtml] = useState(false);

  const [cfgLoaded, setCfgLoaded] = useState(false);
  const [emailCfg, setEmailCfg] = useState<EmailSettingsSummary | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [emlWorking, setEmlWorking] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendSuccess, setSendSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSubject(buildDefaultEmailSubject(run, baselineRuns, selectedApp));
    setSendError(null);
    setSendSuccess(null);
    setCopyState('idle');

    if (isAdmin && !offlineMode) {
      fetch('/api/settings')
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          const em = data?.settings?.email as EmailSettingsSummary | undefined;
          if (em) {
            setEmailCfg(em);
            setTo(em.defaultTo || '');
            setCc(em.defaultCc || '');
            setAttachHtml(em.attachOfflineHtml === true);
            setAttachExcel(em.attachExcel !== false);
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

  const buildPayloadParts = async () => {
    const rawCharts = embedCharts ? await captureActiveViewChartAttachments(theme) : [];
    const chartAttachments: EmailChartAttachment[] = rawCharts.map((c, idx) => ({
      ...c,
      cid: `perfdelta-chart-${idx + 1}@perfdelta`,
    }));

    const attachments: EmailAttachmentPayload[] = chartAttachments.map((c) => ({
      filename: c.filename,
      contentType: c.contentType,
      base64: c.base64,
      cid: c.cid,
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
      });
    }

    const htmlBody = buildEmailHtmlBody({
      run,
      baselineRuns,
      selectedApp,
      shareUrl,
      savedAiSummary,
      chartAttachments,
      attachedFiles: attachedFileNames,
    });

    return { htmlBody, attachments };
  };

  const handleDownloadEml = async () => {
    setEmlWorking(true);
    setSendError(null);
    try {
      const { htmlBody, attachments } = await buildPayloadParts();
      const eml = buildEmlFileString({ subject, to, cc, htmlBody, attachments });
      const fname = downloadEmlDraft(subject, eml);
      setSendSuccess(`Downloaded ${fname} — double-click to open in Outlook / Mail.`);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to build .eml draft.');
    } finally {
      setEmlWorking(false);
    }
  };

  const handleCopyEmail = async () => {
    const res = await copyEmailHtmlToClipboard({
      run,
      baselineRuns,
      selectedApp,
      shareUrl,
      savedAiSummary,
    });
    setCopyState(res);
    window.setTimeout(() => setCopyState('idle'), 2200);
  };

  const handleSendSmtp = async () => {
    setSending(true);
    setSendError(null);
    setSendSuccess(null);
    try {
      const { htmlBody, attachments } = await buildPayloadParts();
      const resp = await fetch('/api/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to,
          cc,
          subject,
          htmlBody,
          attachments,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Failed to send email.');
      }
      setSendSuccess(`Email sent to ${to}!`);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send email.');
    } finally {
      setSending(false);
    }
  };

  const smtpConfigured = Boolean(emailCfg?.host && (emailCfg?.from || emailCfg?.user));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Send or Export Email Report"
    >
      <div className="w-full max-w-2xl rounded-xl border border-[#1F2937] bg-[#111827] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#1F2937] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Mail className="h-4 w-4 text-[#22D3EE]" />
            <div>
              <h2 className="text-sm font-semibold text-[#F9FAFB]">Send / Export Email Report</h2>
              <p className="text-[11px] text-[#9CA3AF]">
                Outlook &amp; Gmail-ready Executive Summary, KPI &amp; Transaction tables, inline charts &amp; attachments
              </p>
            </div>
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
          {/* Zero-Config Quick Options */}
          <div className="rounded-lg border border-[#1F2937] bg-[#0B0F19] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#F9FAFB]">
                Zero-Config Draft &amp; Clipboard (No SMTP Setup Required)
              </span>
              <span className="text-[10.5px] text-[#9CA3AF]">Works for all viewers</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={emlWorking}
                onClick={handleDownloadEml}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#06B6D4]/50 bg-[#06B6D4]/15 px-3 py-1.5 text-xs font-medium text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-50"
              >
                {emlWorking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                Download .eml Draft (Opens in Outlook)
              </button>
              <button
                type="button"
                onClick={handleCopyEmail}
                className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                  copyState === 'copied'
                    ? 'border-[#10B981]/60 bg-[#10B981]/15 text-[#34D399]'
                    : 'border-[#1F2937] bg-[#111827] text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]'
                }`}
              >
                {copyState === 'copied' ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    Copied! Paste in Outlook / Gmail
                  </>
                ) : (
                  <>
                    <ClipboardCopy className="h-3.5 w-3.5" />
                    Copy Email HTML
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Compose / Attachments / Direct SMTP */}
          <div className="rounded-lg border border-[#1F2937] bg-[#0B0F19] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[#F9FAFB]">Email Details &amp; Attachments</span>
              {!offlineMode && isAdmin && onOpenSettings && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                  className="inline-flex items-center gap-1 rounded border border-[#1F2937] px-2 py-0.5 text-[11px] text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                >
                  <Settings className="h-3 w-3" />
                  SMTP Settings
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">Subject</label>
                <input
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">
                  To <span className="text-[#6B7280]">(comma-separated)</span>
                </label>
                <input
                  type="text"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  placeholder="team@company.com, lead@company.com"
                  className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#9CA3AF]">CC</label>
                <input
                  type="text"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                  placeholder="Optional CC recipients"
                  className="w-full rounded-md border border-[#1F2937] bg-[#111827] px-2.5 py-1.5 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-4 pt-1 text-[11.5px] text-[#D1D5DB]">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={embedCharts}
                  onChange={(e) => setEmbedCharts(e.target.checked)}
                />
                Embed Telemetry Charts (PNG)
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={attachExcel}
                  onChange={(e) => setAttachExcel(e.target.checked)}
                />
                Attach Excel (.xlsx)
              </label>
              <label className="flex items-center gap-2 cursor-pointer" title="Note: Gmail and many corporate email gateways block .html attachments">
                <input
                  type="checkbox"
                  checked={attachHtml}
                  onChange={(e) => setAttachHtml(e.target.checked)}
                />
                Attach Offline HTML <span className="text-[10.5px] text-[#9CA3AF]">(Gmail may block .html)</span>
              </label>
            </div>

            {!offlineMode && isAdmin && cfgLoaded && !smtpConfigured && (
              <div className="rounded-md border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-3 py-2 text-[11.5px] text-[#FCD34D]">
                To send directly without Outlook, configure SMTP in <strong>Settings → Email (SMTP)</strong> — or use{' '}
                <strong>Download .eml Draft</strong> above right now.
              </div>
            )}

            {sendError && (
              <div className="rounded-md border border-[#EF4444]/40 bg-[#EF4444]/10 px-3 py-2 text-xs text-[#FCA5A5]">
                {sendError}
              </div>
            )}
            {sendSuccess && (
              <div className="rounded-md border border-[#10B981]/50 bg-[#10B981]/10 px-3 py-2 text-xs text-[#34D399]">
                {sendSuccess}
              </div>
            )}

            {!offlineMode && isAdmin && (
              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  disabled={sending || !smtpConfigured || !to.trim() || !subject.trim()}
                  onClick={handleSendSmtp}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#06B6D4] px-4 py-1.5 text-xs font-semibold text-[#0B0F19] hover:bg-[#22D3EE] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {sending ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Sending Email...
                    </>
                  ) : (
                    <>
                      <Send className="h-3.5 w-3.5" />
                      Send Email via SMTP
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
