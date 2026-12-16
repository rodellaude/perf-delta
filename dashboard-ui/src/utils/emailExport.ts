/**
 * Email Report Builder & RFC-2822 `.eml` Draft Generator (`dashboard-ui/src/utils/emailExport.ts`)
 *
 * Produces Outlook/Gmail/Apple-Mail-safe inline-styled HTML emails, downloadable `.eml`
 * drafts (`X-Unsent: 1` so Outlook opens them directly in Compose mode), and rich clipboard HTML.
 */
import type { EndpointMetric, PerformanceTestRun } from '../types/performance';
import type { ConfluenceChartAttachment } from './confluenceExport';
import { synthesizeExecutiveSummary } from './executiveSummary';
import type { StaticHtmlAiSummary } from './staticHtmlExport';

export interface EmailChartAttachment extends ConfluenceChartAttachment {
  cid: string;
}

export interface EmailAttachmentPayload {
  filename: string;
  contentType: string;
  base64: string;
  cid?: string;
}

export interface EmailReportOptions {
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  selectedApp: string;
  shareUrl?: string;
  savedAiSummary?: StaticHtmlAiSummary | null;
  chartAttachments?: EmailChartAttachment[];
  attachedFiles?: string[];
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inlineMdToHtml(raw: string): string {
  return escapeHtml(raw)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code style="background:#EEF2F7;padding:1px 4px;border-radius:3px;font-family:Consolas,monospace;font-size:11px;">$1</code>');
}

function shortRunCode(run: PerformanceTestRun): string {
  return run.id.replace(/^vault-[a-z0-9_]+-/i, '');
}

function fmtMs(v: number): string {
  if (!Number.isFinite(v)) return '0 ms';
  return `${Math.round(v).toLocaleString('en-US')} ms`;
}

function fmtDelta(cur: number, base: number | undefined, lowerIsBetter = true): { text: string; color: string } {
  if (base === undefined || !Number.isFinite(base) || base <= 0) {
    return { text: '—', color: '#64748B' };
  }
  const pct = ((cur - base) / Math.abs(base)) * 100;
  if (Math.abs(pct) < 0.05) return { text: '0.0%', color: '#64748B' };
  const arrow = pct < 0 ? '▼' : '▲';
  const sign = pct > 0 ? '+' : '';
  const text = `${arrow} ${sign}${pct.toFixed(1)}%`;
  const isGood = lowerIsBetter ? pct <= -1 : pct >= 1;
  const isBad = lowerIsBetter ? pct >= 1 : pct <= -1;
  return { text, color: isGood ? '#059669' : isBad ? '#DC2626' : '#64748B' };
}

export function buildDefaultEmailSubject(
  run: PerformanceTestRun,
  baselineRuns: PerformanceTestRun[],
  selectedApp: string
): string {
  const det = synthesizeExecutiveSummary(run, baselineRuns[0] || null, selectedApp, baselineRuns.slice(1, 4));
  const statusTag = det.overallStatus === 'PASS' ? 'PASSED' : det.overallStatus === 'FAIL' ? 'FAILED' : 'INFO';
  const testTitle = run.name.replace(/^\[Vault\]\s*/i, '').replace(/\s*#[^\s]+$/, '').trim() || run.name;
  const runCode = shortRunCode(run);
  const basePart = baselineRuns.length > 0 ? ` vs #${shortRunCode(baselineRuns[0])}` : '';
  const scopePart = selectedApp && selectedApp !== 'ALL' && selectedApp !== 'Full Run' ? ` [${selectedApp}]` : '';
  return `[${statusTag}] ${testTitle}${scopePart} — #${runCode}${basePart} (Apdex ${det.apdex.score.toFixed(2)})`;
}

export function buildEmailHtmlBody(opts: EmailReportOptions): string {
  const { run, baselineRuns, selectedApp, shareUrl, savedAiSummary, chartAttachments = [], attachedFiles = [] } = opts;
  const primaryBase = baselineRuns[0] || null;
  const extraBases = baselineRuns.slice(1, 4);
  const det = synthesizeExecutiveSummary(run, primaryBase, selectedApp, extraBases);

  const isP90 = (run.sla.rtMetric || 'p95').toLowerCase() === 'p90';
  const rtLabel = isP90 ? 'P90' : 'P95';
  const rtEnabled = run.sla.rtEnabled !== false;
  const errEnabled = run.sla.errorEnabled !== false;

  const statusText = det.overallStatus === 'PASS' ? 'PASSED' : det.overallStatus === 'FAIL' ? 'FAILED' : 'INFO';
  const statusBg = statusText === 'PASSED' ? '#DCFCE7' : statusText === 'FAILED' ? '#FEE2E2' : '#E0F2FE';
  const statusFg = statusText === 'PASSED' ? '#166534' : statusText === 'FAILED' ? '#991B1B' : '#075985';
  const statusBorder = statusText === 'PASSED' ? '#86EFAC' : statusText === 'FAILED' ? '#FCA5A5' : '#7DD3FC';

  const activeParagraphs =
    savedAiSummary && savedAiSummary.paragraphs.length > 0 ? savedAiSummary.paragraphs : det.paragraphs;
  const activeNextSteps =
    savedAiSummary && savedAiSummary.nextSteps.length > 0 ? savedAiSummary.nextSteps : det.nextSteps;

  const runDate = run.startedAt ? run.startedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const scopeDisplay = selectedApp && selectedApp !== 'ALL' ? selectedApp : 'Full Run';

  const summaryItemsHtml = activeParagraphs
    .map((p) => {
      const trimmed = p.trim();
      if (trimmed.startsWith('- ')) {
        return `<li style="margin:3px 0;font-size:12.5px;line-height:1.45;color:#1E293B;">${inlineMdToHtml(trimmed.slice(2))}</li>`;
      }
      return `<p style="margin:6px 0;font-size:12.5px;line-height:1.45;color:#1E293B;">${inlineMdToHtml(trimmed)}</p>`;
    })
    .join('\n');

  const nextStepsHtml =
    activeNextSteps.length > 0
      ? `<p style="margin:10px 0 4px;font-size:12.5px;font-weight:700;color:#0F172A;">Next Steps</p><ul style="margin:0 0 4px 18px;padding:0;">${activeNextSteps
          .map((s) => `<li style="margin:3px 0;font-size:12.5px;line-height:1.45;color:#1E293B;">${inlineMdToHtml(s)}</li>`)
          .join('')}</ul>`
      : '';

  const getRunRt = (r: PerformanceTestRun) =>
    isP90 ? (r.summary.p90ResponseTimeMs ?? r.summary.p95ResponseTimeMs) : r.summary.p95ResponseTimeMs;

  const kpiRows: Array<{ label: string; val: string; lowerIsBetter: boolean; extract: (r: PerformanceTestRun) => number; fmt: (n: number) => string }> = [
    { label: `${rtLabel} Response Time`, val: fmtMs(getRunRt(run)), lowerIsBetter: true, extract: getRunRt, fmt: fmtMs },
    {
      label: 'P90 Response Time',
      val: fmtMs(run.summary.p90ResponseTimeMs ?? run.summary.p95ResponseTimeMs),
      lowerIsBetter: true,
      extract: (r) => r.summary.p90ResponseTimeMs ?? r.summary.p95ResponseTimeMs,
      fmt: fmtMs,
    },
    {
      label: 'Throughput (TPS)',
      val: `${run.summary.avgThroughputRps.toFixed(2)} req/s`,
      lowerIsBetter: false,
      extract: (r) => r.summary.avgThroughputRps,
      fmt: (n) => `${n.toFixed(2)} req/s`,
    },
    {
      label: 'Error Rate',
      val: `${run.summary.errorRatePct.toFixed(2)}%`,
      lowerIsBetter: true,
      extract: (r) => r.summary.errorRatePct,
      fmt: (n) => `${n.toFixed(2)}%`,
    },
    {
      label: 'Total Requests',
      val: run.summary.totalRequests.toLocaleString('en-US'),
      lowerIsBetter: false,
      extract: (r) => r.summary.totalRequests,
      fmt: (n) => n.toLocaleString('en-US'),
    },
    {
      label: 'Apdex Score',
      val: `${det.apdex.score.toFixed(2)} (${det.apdex.rating})`,
      lowerIsBetter: false,
      extract: (r) => r.apdex?.score ?? det.apdex.score,
      fmt: (n) => n.toFixed(2),
    },
  ];

  const thStyle =
    'padding:6px 8px;text-align:left;font-size:11px;font-weight:700;color:#475569;background:#F1F5F9;border-bottom:1px solid #CBD5E1;white-space:nowrap;';
  const tdStyle =
    'padding:5px 8px;font-size:12px;color:#0F172A;border-bottom:1px solid #E2E8F0;line-height:1.35;';

  const kpiHtml = `
<table cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border:1px solid #CBD5E1;margin-top:8px;">
  <thead>
    <tr>
      <th style="${thStyle}">Metric</th>
      <th style="${thStyle}">Current (#${escapeHtml(shortRunCode(run))})</th>
      ${baselineRuns.map((b) => `<th style="${thStyle}">Baseline #${escapeHtml(shortRunCode(b))}</th>`).join('')}
    </tr>
  </thead>
  <tbody>
    ${kpiRows
      .map((row) => {
        const curNum = row.extract(run);
        const baseCells = baselineRuns
          .map((b) => {
            const bNum = row.extract(b);
            const d = fmtDelta(curNum, bNum, row.lowerIsBetter);
            return `<td style="${tdStyle}">${escapeHtml(row.fmt(bNum))} (<span style="color:${d.color};font-weight:700;">${escapeHtml(d.text)}</span>)</td>`;
          })
          .join('');
        return `<tr><td style="${tdStyle}"><strong>${escapeHtml(row.label)}</strong></td><td style="${tdStyle}"><strong>${escapeHtml(row.val)}</strong></td>${baseCells}</tr>`;
      })
      .join('\n')}
  </tbody>
</table>`;

  const chartsHtml =
    chartAttachments.length > 0
      ? `<h3 style="margin:18px 0 6px;font-size:14px;color:#0F172A;">Telemetry Charts</h3>` +
        chartAttachments
          .map(
            (c) =>
              `<p style="margin:8px 0 4px;font-size:12px;font-weight:700;color:#334155;">${escapeHtml(c.title)}</p>` +
              `<p style="margin:0 0 10px;"><img src="cid:${escapeHtml(c.cid)}" alt="${escapeHtml(c.title)}" style="max-width:100%;height:auto;border:1px solid #CBD5E1;border-radius:6px;" /></p>`
          )
          .join('\n')
      : '';

  const baseEpMap = new Map<string, EndpointMetric>();
  if (primaryBase) {
    for (const ep of primaryBase.endpoints) baseEpMap.set(ep.endpoint, ep);
  }
  const sortedEps = [...run.endpoints].sort((a, b) => b.p95 - a.p95);
  const txHtml = `<h3 style="margin:18px 0 6px;font-size:14px;color:#0F172A;">Transaction Breakdown (${sortedEps.length} Transactions)</h3>
<table cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border:1px solid #CBD5E1;">
  <thead>
    <tr>
      <th style="${thStyle}">Status</th>
      <th style="${thStyle}">Transaction</th>
      <th style="${thStyle}">Samples</th>
      <th style="${thStyle}">Avg</th>
      <th style="${thStyle}">P95</th>
      <th style="${thStyle}">TPS</th>
      <th style="${thStyle}">Error %</th>
      ${primaryBase ? `<th style="${thStyle}">P95 Δ</th>` : ''}
    </tr>
  </thead>
  <tbody>
    ${sortedEps
      .map((ep) => {
        const rtBreach = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > (ep.slaP95Ms || run.sla.p95Ms);
        const errBreach = ep.errorBreached !== undefined ? ep.errorBreached : errEnabled && ep.errorPct > run.sla.errorRatePct;
        const breached = rtBreach || errBreach;
        const rowBg = breached ? 'background:#FEF2F2;' : '';
        const badgeHtml = breached
          ? '<span style="display:inline-block;padding:1px 6px;border-radius:4px;background:#FEE2E2;color:#991B1B;font-size:10.5px;font-weight:700;">BREACH</span>'
          : rtEnabled || errEnabled
          ? '<span style="display:inline-block;padding:1px 6px;border-radius:4px;background:#DCFCE7;color:#166534;font-size:10.5px;font-weight:700;">PASS</span>'
          : '<span style="display:inline-block;padding:1px 6px;border-radius:4px;background:#E0F2FE;color:#075985;font-size:10.5px;font-weight:700;">INFO</span>';
        const d = fmtDelta(ep.p95, baseEpMap.get(ep.endpoint)?.p95, true);
        return `<tr style="${rowBg}">
          <td style="${tdStyle}">${badgeHtml}</td>
          <td style="${tdStyle}"><strong>${escapeHtml(ep.endpoint)}</strong></td>
          <td style="${tdStyle}">${ep.samples.toLocaleString('en-US')}</td>
          <td style="${tdStyle}">${fmtMs(ep.avg)}</td>
          <td style="${tdStyle}"><strong>${fmtMs(ep.p95)}</strong></td>
          <td style="${tdStyle}">${ep.throughput.toFixed(2)}</td>
          <td style="${tdStyle}">${ep.errorPct.toFixed(2)}%</td>
          ${primaryBase ? `<td style="${tdStyle}color:${d.color};font-weight:700;">${escapeHtml(d.text)}</td>` : ''}
        </tr>`;
      })
      .join('\n')}
  </tbody>
</table>`;

  const errorsHtml =
    run.errorDetails && run.errorDetails.length > 0
      ? `<h3 style="margin:18px 0 6px;font-size:14px;color:#0F172A;">Error Breakdown (${run.summary.errorRatePct.toFixed(2)}%)</h3>
<table cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border:1px solid #CBD5E1;">
  <thead>
    <tr>
      <th style="${thStyle}">Code</th>
      <th style="${thStyle}">Endpoint</th>
      <th style="${thStyle}">Count</th>
      <th style="${thStyle}">Message</th>
    </tr>
  </thead>
  <tbody>
    ${run.errorDetails
      .slice(0, 20)
      .map(
        (err) =>
          `<tr><td style="${tdStyle}"><strong>${escapeHtml(err.responseCode || 'ERR')}</strong></td><td style="${tdStyle}">${escapeHtml(err.endpoint)}</td><td style="${tdStyle}">${err.count.toLocaleString('en-US')}</td><td style="${tdStyle}">${escapeHtml(err.failureMessage || err.responseMessage || err.url || '')}</td></tr>`
      )
      .join('\n')}
  </tbody>
</table>`
      : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:16px;background:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0F172A;">
  <div style="max-width:860px;margin:0 auto;background:#FFFFFF;border:1px solid #CBD5E1;border-radius:8px;padding:20px 24px;">
    <p style="margin:0 0 12px;font-size:12.5px;color:#334155;">
      <span style="display:inline-block;padding:2px 9px;border-radius:999px;background:${statusBg};color:${statusFg};border:1px solid ${statusBorder};font-weight:700;font-size:11px;">${statusText}</span>
      &nbsp;<strong>Run:</strong> #${escapeHtml(shortRunCode(run))}
      &nbsp;|&nbsp;<strong>Date:</strong> ${escapeHtml(runDate)}
      &nbsp;|&nbsp;<strong>Env:</strong> ${escapeHtml(run.environment)}
      &nbsp;|&nbsp;<strong>Scope:</strong> ${escapeHtml(scopeDisplay)}
      &nbsp;|&nbsp;<strong>Workload:</strong> ${escapeHtml(det.loadPhases.durationDesc)}
    </p>

    <div style="background:#F8FAFC;border:1px solid #CBD5E1;border-left:4px solid #0284C7;border-radius:6px;padding:12px 16px;margin-bottom:14px;">
      <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#0F172A;">
        Executive Summary &middot; Apdex ${det.apdex.score.toFixed(2)} (${escapeHtml(det.apdex.rating)})
      </p>
      ${summaryItemsHtml}
      ${nextStepsHtml}
    </div>

    <h3 style="margin:14px 0 6px;font-size:14px;color:#0F172A;">Key Performance Indicators</h3>
    ${kpiHtml}
    ${chartsHtml}
    ${txHtml}
    ${errorsHtml}

    <hr style="border:none;border-top:1px solid #E2E8F0;margin:18px 0 10px;" />
    <p style="margin:0;font-size:11.5px;color:#64748B;">
      Generated by <strong>Perf-Delta</strong>
      ${shareUrl ? ` &middot; <a href="${escapeHtml(shareUrl)}" style="color:#0284C7;text-decoration:underline;">Open Interactive Dashboard</a>` : ''}
      ${attachedFiles.length > 0 ? ` &middot; Attachments: ${attachedFiles.map((f) => escapeHtml(f)).join(', ')}` : ''}
    </p>
  </div>
</body>
</html>`;
}

function wrapBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

export function buildEmlFileString(params: {
  subject: string;
  to?: string;
  cc?: string;
  htmlBody: string;
  attachments?: EmailAttachmentPayload[];
}): string {
  const mixedBoundary = `----=_PerfDelta_Mixed_${Date.now()}`;
  const relatedBoundary = `----=_PerfDelta_Related_${Date.now()}`;
  const cleanSubj = params.subject.replace(/[\r\n]+/g, ' ').trim();

  const headers: string[] = [
    'X-Unsent: 1',
    'MIME-Version: 1.0',
    `Subject: ${cleanSubj}`,
  ];
  if (params.to && params.to.trim()) headers.push(`To: ${params.to.trim()}`);
  if (params.cc && params.cc.trim()) headers.push(`Cc: ${params.cc.trim()}`);
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);

  const allAtts = params.attachments || [];
  const inlineAtts = allAtts.filter((a) => Boolean(a.cid));
  const fileAtts = allAtts.filter((a) => !a.cid);

  const lines: string[] = [
    ...headers,
    '',
    `--${mixedBoundary}`,
    `Content-Type: multipart/related; boundary="${relatedBoundary}"`,
    '',
    `--${relatedBoundary}`,
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    params.htmlBody,
    '',
  ];

  for (const img of inlineAtts) {
    lines.push(
      `--${relatedBoundary}`,
      `Content-Type: ${img.contentType}; name="${img.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-ID: <${img.cid}>`,
      `Content-Disposition: inline; filename="${img.filename}"`,
      '',
      wrapBase64(img.base64),
      ''
    );
  }

  lines.push(`--${relatedBoundary}--`, '');

  for (const att of fileAtts) {
    lines.push(
      `--${mixedBoundary}`,
      `Content-Type: ${att.contentType}; name="${att.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${att.filename}"`,
      '',
      wrapBase64(att.base64),
      ''
    );
  }

  lines.push(`--${mixedBoundary}--`, '');
  return lines.join('\r\n');
}

export function downloadEmlDraft(subject: string, emlContent: string): string {
  const safeName = subject.replace(/[^a-z0-9_-]+/gi, '_').replace(/^_|_$/g, '').slice(0, 80) || 'Perf-Delta_Report';
  const filename = `${safeName}.eml`;
  const blob = new Blob([emlContent], { type: 'message/rfc822;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}

export async function copyEmailHtmlToClipboard(opts: EmailReportOptions): Promise<'copied' | 'failed'> {
  const html = buildEmailHtmlBody({ ...opts, chartAttachments: [] });
  const plainText = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|h3|tr|li|div)>/gi, '\n')
    .replace(/<t[dh][^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&middot;/g, '·')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (navigator.clipboard && 'ClipboardItem' in window) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plainText], { type: 'text/plain' }),
        }),
      ]);
      return 'copied';
    } catch {
      // Fallback
    }
  }
  try {
    await navigator.clipboard.writeText(plainText);
    return 'copied';
  } catch {
    return 'failed';
  }
}
