/**
 * Confluence Storage Format (XHTML) & Clipboard Rich-Paste Exporter (`dashboard-ui/src/utils/confluenceExport.ts`)
 *
 * Generates native Confluence Cloud / Data Center XHTML (`<ac:structured-macro>`, `<ac:image>`, `<table>`)
 * and Confluence-pasteable Rich HTML / Markdown for zero-API copying.
 */
import type { EndpointMetric, PerformanceTestRun } from '../types/performance';
import { renderChartContainerToPngBlob } from './chartExport';
import { synthesizeExecutiveSummary } from './executiveSummary';
import type { StaticHtmlAiSummary } from './staticHtmlExport';

export interface ConfluenceChartAttachment {
  filename: string;
  contentType: 'image/png';
  base64: string;
  title: string;
}

export interface ConfluenceAttachmentPayload {
  filename: string;
  contentType: string;
  base64: string;
  comment?: string;
}

export interface ConfluenceReportOptions {
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  selectedApp: string;
  shareUrl?: string;
  savedAiSummary?: StaticHtmlAiSummary | null;
  chartAttachments?: ConfluenceChartAttachment[];
  attachedFiles?: string[];
}

function styleTable(html: string): string {
  return html
    .replace(/<table>/g, '<table data-layout="full-width" data-font-size="small" class="wrapped" style="width:100%;">')
    .replace(/<th>([\s\S]*?)<\/th>/g, '<th data-font-size="small"><p data-font-size="small">$1</p></th>')
    .replace(/<td>([\s\S]*?)<\/td>/g, '<td data-font-size="small"><p data-font-size="small">$1</p></td>')
    .replace(/<li(?:\s+style="[^"]*")?>([\s\S]*?)<\/li>/g, '<li data-font-size="small"><p data-font-size="small">$1</p></li>')
    .replace(/<p>/g, '<p data-font-size="small">')
    .replace(/<p\s+style="[^"]*">/g, '<p data-font-size="small">')
    .replace(/<h4>/g, '<h4 data-font-size="small">');
}

function escapeXml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inlineMdToXhtml(raw: string): string {
  const escaped = escapeXml(raw);
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function shortRunCode(run: PerformanceTestRun): string {
  return run.id.replace(/^vault-[a-z0-9_]+-/i, '');
}

function fmtMs(v: number): string {
  if (!Number.isFinite(v)) return '0 ms';
  return `${Math.round(v).toLocaleString('en-US')} ms`;
}

function fmtDelta(cur: number, base: number | undefined, lowerIsBetter = true): { text: string; tone: 'good' | 'bad' | 'neutral' } {
  if (base === undefined || !Number.isFinite(base) || base <= 0) {
    return { text: '—', tone: 'neutral' };
  }
  const pct = ((cur - base) / Math.abs(base)) * 100;
  if (Math.abs(pct) < 0.05) return { text: '0.0%', tone: 'neutral' };
  const arrow = pct < 0 ? '▼' : '▲';
  const sign = pct > 0 ? '+' : '';
  const text = `${arrow} ${sign}${pct.toFixed(1)}%`;
  const isGood = lowerIsBetter ? pct <= -1 : pct >= 1;
  const isBad = lowerIsBetter ? pct >= 1 : pct <= -1;
  return { text, tone: isGood ? 'good' : isBad ? 'bad' : 'neutral' };
}

function statusLozenge(label: string, colour: 'Green' | 'Yellow' | 'Red' | 'Blue' | 'Grey'): string {
  return `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${escapeXml(label)}</ac:parameter></ac:structured-macro>`;
}

export function buildDefaultConfluencePageTitle(
  run: PerformanceTestRun,
  baselineRuns: PerformanceTestRun[],
  selectedApp: string
): string {
  const testTitle = run.name.replace(/^\[Vault\]\s*/i, '').replace(/\s*#[^\s]+$/, '').trim() || run.name;
  const runCode = shortRunCode(run);
  const basePart = baselineRuns.length > 0 ? ` vs #${shortRunCode(baselineRuns[0])}` : '';
  const scopePart = selectedApp && selectedApp !== 'ALL' && selectedApp !== 'Full Run' ? ` [${selectedApp}]` : '';
  const datePart = run.startedAt ? run.startedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  return `${testTitle}${scopePart} — #${runCode}${basePart} (${datePart})`;
}

export function buildConfluenceStorageXhtml(opts: ConfluenceReportOptions): string {
  const { run, baselineRuns, selectedApp, shareUrl, savedAiSummary, chartAttachments = [], attachedFiles = [] } = opts;
  const primaryBase = baselineRuns[0] || null;
  const extraBases = baselineRuns.slice(1, 4);
  const detSummary = synthesizeExecutiveSummary(run, primaryBase, selectedApp, extraBases);

  const isP90 = (run.sla.rtMetric || 'p95').toLowerCase() === 'p90';
  const rtLabel = isP90 ? 'P90' : 'P95';
  const rtEnabled = run.sla.rtEnabled !== false;
  const errEnabled = run.sla.errorEnabled !== false;

  const statusText =
    detSummary.overallStatus === 'PASS'
      ? 'PASSED'
      : detSummary.overallStatus === 'FAIL'
      ? 'FAILED'
      : 'INFO';
  const statusColour: 'Green' | 'Red' | 'Blue' =
    statusText === 'PASSED' ? 'Green' : statusText === 'FAILED' ? 'Red' : 'Blue';

  const activeParagraphs =
    savedAiSummary && savedAiSummary.paragraphs.length > 0 ? savedAiSummary.paragraphs : detSummary.paragraphs;
  const activeNextSteps =
    savedAiSummary && savedAiSummary.nextSteps.length > 0 ? savedAiSummary.nextSteps : detSummary.nextSteps;

  const runDate = run.startedAt ? run.startedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const scopeDisplay = selectedApp && selectedApp !== 'ALL' ? selectedApp : 'Full Run';

  const summaryItemsHtml = activeParagraphs
    .map((p) => {
      const trimmed = p.trim();
      if (trimmed.startsWith('- ')) {
        return `<li style="font-size:12.5px;line-height:1.45;">${inlineMdToXhtml(trimmed.slice(2))}</li>`;
      }
      return `<p style="font-size:12.5px;line-height:1.45;">${inlineMdToXhtml(trimmed)}</p>`;
    })
    .join('\n');

  const nextStepsHtml =
    activeNextSteps.length > 0
      ? `<p style="font-size:12.5px;"><strong>Next Steps</strong></p><ul>${activeNextSteps
          .map((s) => `<li style="font-size:12.5px;line-height:1.45;">${inlineMdToXhtml(s)}</li>`)
          .join('')}</ul>`
      : '';

  // Build KPI comparison table
  const kpiHeaders = [
    'Metric',
    `Current (#${escapeXml(shortRunCode(run))})`,
    ...baselineRuns.map((b) => `Baseline #${escapeXml(shortRunCode(b))}`),
  ];
  const getRunRt = (r: PerformanceTestRun) =>
    isP90 ? (r.summary.p90ResponseTimeMs ?? r.summary.p95ResponseTimeMs) : r.summary.p95ResponseTimeMs;

  const kpiRows: Array<{ label: string; val: string; lowerIsBetter: boolean; extract: (r: PerformanceTestRun) => number; fmt: (n: number) => string }> = [
    {
      label: `${rtLabel} Response Time`,
      val: fmtMs(getRunRt(run)),
      lowerIsBetter: true,
      extract: getRunRt,
      fmt: fmtMs,
    },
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
      val: `${detSummary.apdex.score.toFixed(2)} (${detSummary.apdex.rating})`,
      lowerIsBetter: false,
      extract: (r) => (r.apdex?.score ?? detSummary.apdex.score),
      fmt: (n) => n.toFixed(2),
    },
  ];

  const kpiColGroup = `<colgroup><col style="width:210px;" /><col style="width:160px;" />${baselineRuns
    .map(() => '<col style="width:170px;" />')
    .join('')}</colgroup>`;

  const kpiTableHtml = `
<table>
  ${kpiColGroup}
  <thead>
    <tr>${kpiHeaders.map((h) => `<th>${h}</th>`).join('')}</tr>
  </thead>
  <tbody>
    ${kpiRows
      .map((row) => {
        const curNum = row.extract(run);
        const baseCells = baselineRuns
          .map((b) => {
            const bNum = row.extract(b);
            const d = fmtDelta(curNum, bNum, row.lowerIsBetter);
            const colorStyle =
              d.tone === 'good'
                ? ' style="color:#059669;font-weight:bold;"'
                : d.tone === 'bad'
                ? ' style="color:#DC2626;font-weight:bold;"'
                : '';
            return `<td>${escapeXml(row.fmt(bNum))} (<span${colorStyle}>${escapeXml(d.text)}</span>)</td>`;
          })
          .join('');
        return `<tr><td><strong>${escapeXml(row.label)}</strong></td><td><strong>${escapeXml(row.val)}</strong></td>${baseCells}</tr>`;
      })
      .join('\n    ')}
  </tbody>
</table>`;

  // Embedded Charts Section
  const chartsHtml =
    chartAttachments.length > 0
      ? `<h4>Telemetry &amp; Performance Charts</h4>\n` +
        chartAttachments
          .map(
            (ch) =>
              `<p style="font-size:12.5px;"><strong>${escapeXml(ch.title)}</strong></p>` +
              `<p><ac:image ac:width="960"><ri:attachment ri:filename="${escapeXml(ch.filename)}" /></ac:image></p>`
          )
          .join('\n')
      : '';

  // Scenario Breakdown Table
  const baseScenMap = new Map<string, number>();
  if (primaryBase) {
    for (const s of primaryBase.scenarios || []) {
      baseScenMap.set(`${s.appName}|${s.scenario}`, s.p95);
      if (!baseScenMap.has(s.scenario)) baseScenMap.set(s.scenario, s.p95);
    }
  }
  const scenColGroup = `<colgroup><col style="width:280px;" /><col style="width:140px;" /><col style="width:76px;" /><col style="width:74px;" /><col style="width:74px;" /><col style="width:64px;" /><col style="width:68px;" />${
    primaryBase ? '<col style="width:86px;" />' : ''
  }</colgroup>`;
  const scenariosHtml =
    run.scenarios && run.scenarios.length > 0
      ? `<h4>Scenario / User Journey Breakdown</h4>
<table>
  ${scenColGroup}
  <thead>
    <tr>
      <th>Scenario</th>
      <th>Application</th>
      <th>Samples</th>
      <th>Avg</th>
      <th>P95</th>
      <th>TPS</th>
      <th>Err %</th>
      ${primaryBase ? `<th>Δ #${escapeXml(shortRunCode(primaryBase))}</th>` : ''}
    </tr>
  </thead>
  <tbody>
    ${[...run.scenarios]
      .sort((a, b) => b.p95 - a.p95)
      .map((s) => {
        const bP95 = baseScenMap.get(`${s.appName}|${s.scenario}`) ?? baseScenMap.get(s.scenario);
        const d = fmtDelta(s.p95, bP95, true);
        return `<tr>
          <td><strong>${escapeXml(s.scenario)}</strong></td>
          <td>${escapeXml(s.appName)}</td>
          <td>${s.samples.toLocaleString('en-US')}</td>
          <td>${fmtMs(s.avg)}</td>
          <td><strong>${fmtMs(s.p95)}</strong></td>
          <td>${s.throughput.toFixed(2)}</td>
          <td>${s.errorPct.toFixed(2)}%</td>
          ${primaryBase ? `<td>${escapeXml(d.text)}</td>` : ''}
        </tr>`;
      })
      .join('\n    ')}
  </tbody>
</table>`
      : '';

  // Transaction Breakdown Table
  const baseEpMap = new Map<string, EndpointMetric>();
  if (primaryBase) {
    for (const ep of primaryBase.endpoints) {
      baseEpMap.set(ep.endpoint, ep);
    }
  }
  const sortedEps = [...run.endpoints].sort((a, b) => b.p95 - a.p95);
  const txColGroup = `<colgroup><col style="width:76px;" /><col style="width:320px;" /><col style="width:180px;" /><col style="width:76px;" /><col style="width:72px;" /><col style="width:72px;" /><col style="width:72px;" /><col style="width:72px;" /><col style="width:64px;" /><col style="width:68px;" />${
    primaryBase ? '<col style="width:86px;" />' : ''
  }</colgroup>`;
  const txTableHtml = `<h4>Transaction Breakdown (${sortedEps.length} Transactions)</h4>
<table>
  ${txColGroup}
  <thead>
    <tr>
      <th>Status</th>
      <th>Transaction</th>
      <th>Scenario</th>
      <th>Samples</th>
      <th>Avg</th>
      <th>P90</th>
      <th>P95</th>
      <th>Max</th>
      <th>TPS</th>
      <th>Err %</th>
      ${primaryBase ? `<th>Δ #${escapeXml(shortRunCode(primaryBase))}</th>` : ''}
    </tr>
  </thead>
  <tbody>
    ${sortedEps
      .map((ep) => {
        const rtBreach = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > (ep.slaP95Ms || run.sla.p95Ms);
        const errBreach = ep.errorBreached !== undefined ? ep.errorBreached : errEnabled && ep.errorPct > run.sla.errorRatePct;
        const badge =
          rtBreach || errBreach
            ? statusLozenge('BREACH', 'Red')
            : rtEnabled || errEnabled
            ? statusLozenge('PASS', 'Green')
            : statusLozenge('INFO', 'Blue');
        const bEp = baseEpMap.get(ep.endpoint);
        const d = fmtDelta(ep.p95, bEp?.p95, true);
        return `<tr>
          <td>${badge}</td>
          <td><strong>${escapeXml(ep.endpoint)}</strong></td>
          <td>${escapeXml(ep.scenario || '')}</td>
          <td>${ep.samples.toLocaleString('en-US')}</td>
          <td>${fmtMs(ep.avg)}</td>
          <td>${fmtMs(ep.p90)}</td>
          <td><strong>${fmtMs(ep.p95)}</strong></td>
          <td>${fmtMs(ep.max)}</td>
          <td>${ep.throughput.toFixed(2)}</td>
          <td>${ep.errorPct.toFixed(2)}%</td>
          ${primaryBase ? `<td>${escapeXml(d.text)}</td>` : ''}
        </tr>`;
      })
      .join('\n    ')}
  </tbody>
</table>`;

  // Errors Table (if any)
  const errorsHtml =
    run.errorDetails && run.errorDetails.length > 0
      ? `<h4>Error Breakdown (${run.summary.errorRatePct.toFixed(2)}%)</h4>
<table>
  <colgroup><col style="width:84px;" /><col style="width:240px;" /><col style="width:76px;" /><col style="width:480px;" /></colgroup>
  <thead>
    <tr><th>Code</th><th>Endpoint</th><th>Count</th><th>Sample Message</th></tr>
  </thead>
  <tbody>
    ${run.errorDetails
      .slice(0, 25)
      .map(
        (err) =>
          `<tr><td><strong>${escapeXml(err.responseCode || 'ERR')}</strong></td><td>${escapeXml(err.endpoint)}</td><td>${err.count.toLocaleString('en-US')}</td><td>${escapeXml(err.failureMessage || err.responseMessage || err.url || '')}</td></tr>`
      )
      .join('\n    ')}
  </tbody>
</table>`
      : '';

  const linksAndFilesParts: string[] = [];
  if (shareUrl) {
    linksAndFilesParts.push(`<a href="${escapeXml(shareUrl)}">Open Interactive Dashboard in Perf-Delta</a>`);
  }
  if (attachedFiles.length > 0) {
    linksAndFilesParts.push(`Attached files on this page: ${attachedFiles.map((f) => `<code>${escapeXml(f)}</code>`).join(', ')}`);
  }

  return styleTable(`
<p style="font-size:12.5px;line-height:1.45;">
  ${statusLozenge(statusText, statusColour)}
  &nbsp;<strong>Run:</strong> #${escapeXml(shortRunCode(run))}
  &nbsp;|&nbsp;<strong>Date:</strong> ${escapeXml(runDate)}
  &nbsp;|&nbsp;<strong>Env:</strong> ${escapeXml(run.environment)}
  &nbsp;|&nbsp;<strong>Scope:</strong> ${escapeXml(scopeDisplay)}
  &nbsp;|&nbsp;<strong>Workload:</strong> ${escapeXml(detSummary.loadPhases.durationDesc)}
</p>

<ac:structured-macro ac:name="info">
  <ac:parameter ac:name="title">Executive Summary · Apdex ${detSummary.apdex.score.toFixed(2)} (${escapeXml(detSummary.apdex.rating)})</ac:parameter>
  <ac:rich-text-body>
    ${summaryItemsHtml}
    ${nextStepsHtml}
  </ac:rich-text-body>
</ac:structured-macro>

<h4>Key Performance Indicators</h4>
${kpiTableHtml}
${chartsHtml}
${scenariosHtml}
${txTableHtml}
${errorsHtml}
${
  linksAndFilesParts.length > 0
    ? `<hr /><p style="font-size:11.5px;"><em>Generated by Perf-Delta · ${linksAndFilesParts.join(' · ')}</em></p>`
    : `<hr /><p style="font-size:11.5px;"><em>Generated by Perf-Delta</em></p>`
}
`.trim());
}

export async function copyReportForConfluence(opts: ConfluenceReportOptions): Promise<'copied' | 'failed'> {
  const storage = buildConfluenceStorageXhtml(opts);
  // Strip Confluence-only <ac:*> / <ri:*> tags into clean semantic HTML so pasting into Confluence's
  // rich-text editor produces native headings, bold text, lists, and tables cleanly.
  const richHtml = storage
    .replace(/<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">[^<]*<\/ac:parameter><ac:parameter ac:name="title">([^<]*)<\/ac:parameter><\/ac:structured-macro>/g, '<strong>[$1]</strong>')
    .replace(/<ac:structured-macro ac:name="info">\s*<ac:parameter ac:name="title">([^<]*)<\/ac:parameter>\s*<ac:rich-text-body>/g, '<blockquote><p><strong>$1</strong></p>')
    .replace(/<\/ac:rich-text-body>\s*<\/ac:structured-macro>/g, '</blockquote>')
    .replace(/<ac:image[^>]*>[\s\S]*?<\/ac:image>/g, '');

  const plainText = richHtml
    .replace(/<\/(p|h1|h2|h3|tr|li|blockquote)>/gi, '\n')
    .replace(/<td[^>]*>/gi, ' | ')
    .replace(/<th[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (navigator.clipboard && 'ClipboardItem' in window) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([richHtml], { type: 'text/html' }),
          'text/plain': new Blob([plainText], { type: 'text/plain' }),
        }),
      ]);
      return 'copied';
    } catch {
      // Fallback to plain text
    }
  }
  try {
    await navigator.clipboard.writeText(plainText);
    return 'copied';
  } catch {
    return 'failed';
  }
}

export function downloadConfluenceStorageXml(title: string, storageXhtml: string): string {
  const safeName = title.replace(/[^a-z0-9_-]+/gi, '_').replace(/^_|_$/g, '').slice(0, 80) || 'perf-delta-confluence';
  const filename = `${safeName}.xhtml`;
  const blob = new Blob([storageXhtml], { type: 'application/xhtml+xml;charset=utf-8' });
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

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function captureActiveViewChartAttachments(
  theme: 'dark' | 'light'
): Promise<ConfluenceChartAttachment[]> {
  const containers = Array.from(document.querySelectorAll('[data-confluence-chart]')) as HTMLElement[];
  const targets =
    containers.length > 0
      ? containers.slice(0, 4)
      : (Array.from(document.querySelectorAll('.recharts-wrapper')).slice(0, 4) as HTMLElement[]);

  const out: ConfluenceChartAttachment[] = [];
  for (let i = 0; i < targets.length; i++) {
    const el = targets[i];
    const title = el.getAttribute('data-confluence-chart') || `Telemetry Chart ${i + 1}`;
    const blob = await renderChartContainerToPngBlob(el, title, theme);
    if (!blob) continue;
    const base64 = await blobToBase64(blob);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `chart-${i + 1}`;
    out.push({
      filename: `perf-delta-${i + 1}-${slug}.png`,
      contentType: 'image/png',
      base64,
      title,
    });
  }
  return out;
}
