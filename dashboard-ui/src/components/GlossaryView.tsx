/**
 * Comprehensive Help & Glossary Center (`dashboard-ui/src/components/GlossaryView.tsx`)
 *
 * 5-section in-app help center for both non-technical stakeholders and Admin engineers:
 *  1. Quick Start & Reading Guide (60s walkthrough, Apdex scale, shortcuts)
 *  2. Charts & Studio Guide (9 Diagnostic Tabs matrix + Chart Studio how-to)
 *  3. Data Sources & Registration (6 built-in tools + custom CSV, filenames, CLI)
 *  4. FAQ & Troubleshooting (interactive accordion)
 *  5. Performance Glossary (22 searchable, category-filtered engineering terms)
 *
 * Exports `GLOSSARY_ENTRIES` for reuse in `staticHtmlExport.ts`.
 */
import React, { useMemo, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  Database,
  Filter,
  HelpCircle,
  Layers,
  Palette,
  Search,
  Share2,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react';

export interface GlossaryEntry {
  catId: 'LOAD' | 'LATENCY' | 'SLA' | 'DELTA';
  category: string;
  term: string;
  formula: string;
  interpretation: string;
}

export const GLOSSARY_ENTRIES: GlossaryEntry[] = [
  // LOAD
  {
    catId: 'LOAD',
    category: 'Load & Throughput',
    term: 'Max Virtual Users (VU)',
    formula: "SUM(GREATEST(MAX(allThreads), COUNT(DISTINCT CONCAT(thread_group, '|', threadName))))",
    interpretation:
      'Peak concurrent simulated users across all application test plans. In multi-JMX/multi-CSV distributed architectures, active threads are summed across distinct thread pools to determine true simultaneous load without thread index collisions.',
  },
  {
    catId: 'LOAD',
    category: 'Load & Throughput',
    term: 'Workload Phases (Ramp-up, Steady State, Ramp-down)',
    formula: 'Telemetry thread boundary analysis across application workloads',
    interpretation:
      'Partitions test execution into distinct phases: Ramp-up (virtual user climb), Steady State (sustained target concurrency), and Ramp-down (cooldown). Automatically derived from concurrency telemetry to evaluate steady-state performance.',
  },
  {
    catId: 'LOAD',
    category: 'Load & Throughput',
    term: 'Throughput (TPS / req/s) & Steady-State TPS',
    formula: 'Successful Transactions / Duration (secs)',
    interpretation:
      'Rate of successful requests processed per second. Full-run TPS averages across the entire test window, while Steady-State TPS isolates sustained capacity during peak load, eliminating dilution from warmup or ramp-down.',
  },
  {
    catId: 'LOAD',
    category: 'Load & Throughput',
    term: 'Total Requests / Transactions',
    formula: 'COUNT(*) across the test window',
    interpretation:
      'Total volume of transaction samples executed during the run (including both passed and failed requests). Used to verify test workload volume against baseline.',
  },
  {
    catId: 'LOAD',
    category: 'Load & Throughput',
    term: 'Load Burden (%) & System Processing Time',
    formula: '(SUM(elapsed) / Total Run Elapsed) * 100',
    interpretation:
      'Measures cumulative server execution time consumed by a transaction across all its executions. Highlights high-volume moderate-latency transactions that consume the bulk of CPU, thread pool, and database capacity even when individual latencies pass SLA.',
  },
  {
    catId: 'LOAD',
    category: 'Load & Throughput',
    term: 'Scalability Knee Point',
    formula: 'TPS & P95 plotted vs Active VUs',
    interpretation:
      'The concurrency threshold where throughput flattens (or drops) while P95 response time spikes sharply, indicating CPU, database connection pool, or thread saturation.',
  },

  // LATENCY
  {
    catId: 'LATENCY',
    category: 'Response Time & Percentiles',
    term: 'P95 / P90 Response Time (ms)',
    formula: 'QUANTILE_CONT(elapsed, 0.95) / QUANTILE_CONT(elapsed, 0.90)',
    interpretation:
      'The 95th (or 90th) percentile transaction response time in milliseconds. 95% of executed requests completed at or below this latency, isolating typical user experience from extreme single-request outliers.',
  },
  {
    catId: 'LATENCY',
    category: 'Response Time & Percentiles',
    term: 'Steady-State Response Time (ms)',
    formula: 'QUANTILE_CONT(elapsed, 0.95) during steady state',
    interpretation:
      'Percentile response time evaluated strictly within the sustained steady-state window. Prevents low-load warmup or ramp-up periods from artificially lowering perceived latency under load.',
  },
  {
    catId: 'LATENCY',
    category: 'Response Time & Percentiles',
    term: 'SLA Threshold & Tolerance Band',
    formula: 'Threshold * (1 + Tolerance % / 100)',
    interpretation:
      'Maximum acceptable response time configured per transaction (or default fallback) in SLA/performance-sla.yaml. A transaction passes if its actual percentile RT stays within the threshold plus any configured tolerance band.',
  },
  {
    catId: 'LATENCY',
    category: 'Response Time & Percentiles',
    term: 'Apdex (Application Performance Index)',
    formula: '(Satisfied + 0.5 * Tolerating) / Total Samples',
    interpretation:
      'Open international standard (0.00 to 1.00) measuring end-user satisfaction. Each transaction is judged against its specific target threshold (T): Satisfied (elapsed <= T), Tolerating (T < elapsed <= 4T), Frustrated (elapsed > 4T or HTTP Error). Industry ratings: >= 0.94 Excellent, >= 0.85 Good, >= 0.70 Fair, >= 0.50 Poor, < 0.50 Unacceptable.',
  },
  {
    catId: 'LATENCY',
    category: 'Response Time & Percentiles',
    term: 'Variance / Impact vs SLA (▲ +X%)',
    formula: '((Actual RT - SLA Threshold) / SLA Threshold) * 100',
    interpretation:
      'Percentage by which a transaction exceeded (▲ +X% breach) or remained below (▼ -X% headroom) its configured Response Time SLA threshold.',
  },
  {
    catId: 'LATENCY',
    category: 'Response Time & Percentiles',
    term: 'Pareto / Time-Impact Share (%)',
    formula: '(COUNT * AVG(elapsed)) / Total Run Elapsed Time',
    interpretation:
      'Ranks transactions by total cumulative time spent (volume × average latency) to spotlight the 20% of endpoints consuming 80% of total server processing time.',
  },

  // SLA
  {
    catId: 'SLA',
    category: 'SLA & Evaluation Rules',
    term: 'Overall Status (PASS / FAIL)',
    formula: 'VU Pass AND App TPS Pass AND Scenario RT Pass AND Scenario Error Pass',
    interpretation:
      'Top-level executive release gate. Evaluates to PASS only when all enabled SLA dimensions pass across all tested applications and scenarios.',
  },
  {
    catId: 'SLA',
    category: 'SLA & Evaluation Rules',
    term: 'Scenario (Logical Scenario / Thread Group)',
    formula: "TRIM(REGEXP_REPLACE(thread_group, '\\s+\\d+-\\d+$', ''))",
    interpretation:
      'A business user journey or flow group aggregated across load generators. Strips thread instance suffixes so distributed virtual users collapse into one logical scenario.',
  },
  {
    catId: 'SLA',
    category: 'SLA & Evaluation Rules',
    term: 'Transactions Met RT SLA (X / Y)',
    formula: 'Passed Transactions / Total Distinct Transactions in Scenario',
    interpretation:
      'Proportion of distinct transaction steps within a Scenario or Application whose percentile response time satisfied the SLA threshold.',
  },
  {
    catId: 'SLA',
    category: 'SLA & Evaluation Rules',
    term: 'TPS / Error / RT SLA Pass Rate (%)',
    formula: '(Passed Entities / Total Entities) * 100',
    interpretation:
      'Scorecard pass rates measuring the percentage of Applications (for TPS), Scenarios (for Error Rate), and Transactions (for Response Time) that met SLA.',
  },
  {
    catId: 'SLA',
    category: 'SLA & Evaluation Rules',
    term: 'Label Exclusions & Parallel Controller Filtering',
    formula: "label NOT IN (label_exclusions) AND label NOT LIKE '%bzm - Parallel Controller%'",
    interpretation:
      'Automatic pre-filtering of synthetic pacing timers (e.g. c_Thinktime, dw_pacing), debug samplers, and BlazeMeter Parallel Controller containers so statistics and error counts reflect real user transactions only.',
  },

  // DELTA
  {
    catId: 'DELTA',
    category: 'Baseline & Error Analysis',
    term: 'Baseline Delta (▲ / ▼ %)',
    formula: '((Current - Baseline) / Baseline) * 100',
    interpretation:
      'Relative percentage change compared to the Baseline Run. Color-coded by metric polarity: emerald when performance improved (higher TPS, or lower Response Time / Error Rate) and crimson when degraded.',
  },
  {
    catId: 'DELTA',
    category: 'Baseline & Error Analysis',
    term: 'Error Rate (%)',
    formula: '(Failed Transactions / Total Transactions) * 100',
    interpretation:
      'Percentage of transactions that returned non-success status or HTTP errors. Evaluated against the configured Application Error Rate SLA threshold.',
  },
  {
    catId: 'DELTA',
    category: 'Baseline & Error Analysis',
    term: 'Error Pareto & Share (%)',
    formula: '(Transaction Errors / Total Run Errors) * 100',
    interpretation:
      'Ranks failing HTTP status codes and transactions from highest to lowest error count to isolate the top root-cause contributors.',
  },
  {
    catId: 'DELTA',
    category: 'Baseline & Error Analysis',
    term: 'HTTP Code, URL & Failure Message',
    formula: 'Grouped by responseCode, URL, responseMessage, failureMessage',
    interpretation:
      'Granular failure breakdown inside Errors & Diagnostics showing exact HTTP status codes (e.g., HTTP 500, HTTP 502, Non-HTTP timeout), failing request URLs, and assertion failure details.',
  },
  {
    catId: 'DELTA',
    category: 'Baseline & Error Analysis',
    term: 'Canonical Performance Schema & Pre-Aggregated Vault',
    formula: 'performance_history + agg_* summary tables in DuckDB',
    interpretation:
      'Unified schema standardizing external tool results (JMeter, NeoLoad, k6, LoadRunner, Gatling, Locust, and custom CSVs) into canonical columns with pre-aggregated summary tables created at registration for sub-second dashboard queries.',
  },
];

const CATEGORIES: { id: 'ALL' | 'LOAD' | 'LATENCY' | 'SLA' | 'DELTA'; label: string }[] = [
  { id: 'ALL', label: `All Terms (${GLOSSARY_ENTRIES.length})` },
  { id: 'LOAD', label: 'Load & Throughput' },
  { id: 'LATENCY', label: 'Response Time & Percentiles' },
  { id: 'SLA', label: 'SLA & Evaluation Rules' },
  { id: 'DELTA', label: 'Baseline & Error Analysis' },
];

type HelpSubTab = 'guide' | 'charts' | 'sources' | 'faq' | 'glossary';

interface GlossaryViewProps {
  isAdmin?: boolean;
  offlineMode?: boolean;
}

const DIAGNOSTIC_GUIDE_ROWS = [
  {
    tab: 'Response Time Histogram',
    purpose: 'Spot bimodal latency (e.g., cache hits vs cache misses) and long-tail clusters.',
    tip: 'Switch bin width (50ms–1000ms) and Group By Scenario or HTTP Status to isolate slow clusters.',
  },
  {
    tab: 'Throughput',
    purpose: 'Verify traffic shape across ramp-up, steady state, and ramp-down.',
    tip: 'Toggle Tx/Bucket, TPS, or TPM and compare baselines using Overlay or Side-by-Side.',
  },
  {
    tab: 'Response Time Over Time',
    purpose: 'Detect latency creep, garbage-collection spikes, or degradation under sustained load.',
    tip: 'Use Raw Samples (Scatter) to inspect individual slow outliers and Pass/Fail dots directly.',
  },
  {
    tab: 'Latency Breakdown',
    purpose: 'Separate TCP/TLS Connect, Server Wait (TTFB), and Content Download time.',
    tip: 'High TTFB points to backend/DB bottlenecks; high Download points to large/uncompressed payloads.',
  },
  {
    tab: 'Scalability (Knee)',
    purpose: 'Find the concurrency knee where TPS flattens while P95 latency spikes.',
    tip: 'Switch X-Axis to Elapsed Time if a non-JMeter source did not record active VUs.',
  },
  {
    tab: 'Percentile Profile',
    purpose: 'Inspect the full latency curve from P10 through P99.9 in one view.',
    tip: 'Great for spotting tail-latency regressions that P50/Avg hides.',
  },
  {
    tab: 'Errors & HTTP Status',
    purpose: 'See when errors occurred during the test and which HTTP status codes dominated.',
    tip: 'Cross-check error spikes against Throughput or Scalability to see if errors correlate with load.',
  },
  {
    tab: 'Top Bottlenecks (Pareto)',
    purpose: 'Rank endpoints by P95, Error Count, or Total Time Share (count × avg).',
    tip: 'Use Total Time Share to find the 20% of endpoints consuming 80% of total server time.',
  },
  {
    tab: 'Network & Payload',
    purpose: 'Track MB/s Received & Sent and average KB/transaction over time.',
    tip: 'Spots uncompressed responses, payload bloat, or bandwidth bottlenecks.',
  },
];

const SUPPORTED_TOOLS_ROWS = [
  { tool: 'Apache JMeter', ext: '.csv, .jtl', mode: 'Wide CSV', notes: 'Full support for Latency (TTFB), Connect, allThreads, bytes, and sentBytes.' },
  { tool: 'Tricentis NeoLoad', ext: '.csv', mode: 'Wide CSV', notes: 'Maps Time, Response time, Element, User Path, and Virtual User ID.' },
  { tool: 'Grafana k6', ext: '.csv', mode: 'k6 Long CSV', notes: 'Extracts http_req_duration rows and joins vus concurrency automatically in DuckDB.' },
  { tool: 'OpenText LoadRunner', ext: '.csv', mode: 'Wide CSV (s → ms)', notes: 'Automatically scales Response Time from seconds to milliseconds (× 1,000).' },
  { tool: 'Gatling', ext: '.log, .tsv, .csv', mode: 'Gatling Log', notes: 'Parses headerless simulation.log REQUEST lines (elapsed = endMs − startMs, OK/KO).' },
  { tool: 'Locust', ext: '.csv', mode: 'Wide CSV', notes: 'Expects per-request CSV logs (timestamp, name, response_time, status_code, response_length).' },
  { tool: 'Custom CSV Profiles', ext: '.csv, .tsv, .jtl, .log', mode: 'Configurable', notes: 'Add Artillery, BlazeMeter, Azure Load Testing, or wrk in Settings → Data Sources.' },
];

const FAQ_ITEMS = [
  {
    q: 'Why does a transaction show 0% errors in Overview, yet Errors & Diagnostics shows an HTTP 502?',
    a: 'Overview and Transactions respect your workspace Label Inclusions (for example, top-level "UJ" user journey transactions). Detailed Error & URL Drilldown intentionally stays at the unfiltered sub-sampler level so hidden HTTP 5xx failures inside a parent transaction are never missed.',
  },
  {
    q: 'Why did a newly registered run show 0 transactions on the dashboard?',
    a: 'Check Settings → Label Exclusions & Inclusions. If an active Label Inclusion prefix (such as "UJ") is set, only transactions starting with that prefix are displayed. Clear or update the inclusion rule to show transactions from other naming schemes (like k6 or LoadRunner).',
  },
  {
    q: 'Why do Latency Breakdown, Scalability, or Network charts show an unavailable-telemetry notice?',
    a: 'Some tools (e.g., NeoLoad, Gatling, or minimal custom CSVs) do not export TCP Connect, TTFB, byte counts, or active VU columns. Perf-Delta automatically detects missing telemetry and displays a notice instead of misleading charts.',
  },
  {
    q: 'How do I share my exact filtered view or send a report to stakeholders without server access?',
    a: 'Click Share in the top bar to copy a read-only URL that preserves your active run, up to 4 baselines, tab, and multi-select filters. For email or offline archiving, click HTML to export a self-contained single-file interactive report (zero external CDNs).',
  },
  {
    q: 'How do I switch between Dark and Low-Glare Light themes?',
    a: 'Click the Light / Dark button in the top navigation bar to toggle instantly. Admins can choose which Dark preset (Cyber Slate, Obsidian Graphite, Midnight Indigo, Coastal Dusk) and Low-Glare Light preset (Soft Slate, Warm Stone, Sage Olive) to use in Settings → General.',
  },
  {
    q: 'Can I register files that do not follow the 5-segment naming convention?',
    a: 'Yes! When you upload or preview a file like k6-output.csv or simulation.log in Register Run (or Settings → Manage Runs), Manual Run Metadata fields (Project, Test Type, App Name, Build ID) appear automatically. Build / Run IDs accept alphanumeric values (e.g., RC1, v2.4-beta, GH-1042) — just avoid underscores (_) in auto-parsed filenames and URL-reserved characters (/, ?, #, %). In CLI mode, pass --projectName, --testName, --appName, and --runId.',
  },
  {
    q: 'How do I integrate Perf-Delta into CI/CD pipelines (Linux, GitHub Actions, GitLab CI, Azure DevOps, Jenkins)?',
    a: 'For ephemeral cloud runners, push results over HTTP: authenticate via POST /api/auth/login (Admin credentials stored as CI secrets), upload files via multipart/form-data to POST /api/runs/register (with replaceExisting=true for safe retries), then optionally query GET /api/runs to gate builds on overallStatus. For self-hosted Linux/Windows runners on the same host as Performance_Vault.db, run node dashboard-api/register-cli.js directly. On Linux, use ./launch-dashboard.sh and run npm install on the Linux host (glibc x64/arm64) so DuckDB native binaries match the OS.',
  },
  {
    q: 'How do I reset a forgotten Admin password?',
    a: 'Open secrets.yaml in the project root, delete the admin_password_hash line, refresh http://localhost:8080, and click Login to run First-Time Admin Setup again.',
  },
];

export const GlossaryView: React.FC<GlossaryViewProps> = ({
  isAdmin = false,
  offlineMode = false,
}) => {
  const [subTab, setSubTab] = useState<HelpSubTab>('guide');
  const [category, setCategory] = useState<'ALL' | 'LOAD' | 'LATENCY' | 'SLA' | 'DELTA'>('ALL');
  const [search, setSearch] = useState('');
  const [openFaqIdx, setOpenFaqIdx] = useState<number | null>(0);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const filteredGlossary = useMemo(() => {
    const q = search.trim().toLowerCase();
    return GLOSSARY_ENTRIES.filter((item) => {
      const catOk = category === 'ALL' || item.catId === category;
      if (!catOk) return false;
      if (!q) return true;
      return (
        item.term.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.formula.toLowerCase().includes(q) ||
        item.interpretation.toLowerCase().includes(q)
      );
    });
  }, [category, search]);

  const copyCommand = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(id);
      window.setTimeout(() => setCopiedCmd(null), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const navTabs: { id: HelpSubTab; label: string; icon: React.ReactNode }[] = [
    { id: 'guide', label: 'Quick Start & Reading Guide', icon: <Compass className="h-3.5 w-3.5" /> },
    { id: 'charts', label: 'Charts & Studio Guide', icon: <BarChart3 className="h-3.5 w-3.5" /> },
    { id: 'sources', label: 'Data Sources & CLI', icon: <Database className="h-3.5 w-3.5" /> },
    { id: 'faq', label: 'FAQ & Troubleshooting', icon: <HelpCircle className="h-3.5 w-3.5" /> },
    { id: 'glossary', label: `Glossary (${GLOSSARY_ENTRIES.length})`, icon: <BookOpen className="h-3.5 w-3.5" /> },
  ];

  return (
    <section className="space-y-3">
      {/* Help Center Header & Sub-Tab Strip */}
      <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              <HelpCircle className="h-4 w-4 text-[#06B6D4]" />
              Perf-Delta Help Center &amp; Performance Glossary
            </h2>
            <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
              Plain-English reading guide for stakeholders, chart &amp; data source documentation for engineers, and metric formulas.
            </p>
          </div>
          <span className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10.5px] font-medium text-[#9CA3AF]">
            {offlineMode ? 'Offline Report Mode' : isAdmin ? 'Admin Mode' : 'Read-Only Viewer'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-md border border-[#1F2937] bg-[#0B0F19] p-1 text-xs">
          {navTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 font-medium transition-colors ${
                subTab === t.id
                  ? 'bg-[#06B6D4]/20 text-[#22D3EE]'
                  : 'text-[#9CA3AF] hover:bg-[#1F2937]/40 hover:text-[#F9FAFB]'
              }`}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: QUICK START & READING GUIDE */}
      {subTab === 'guide' && (
        <div className="space-y-3">
          {/* 60-Second Stakeholder Walkthrough */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              How to Read a Perf-Delta Report in 60 Seconds
            </h3>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {[
                {
                  step: '01',
                  title: 'Check the Executive Summary',
                  desc: 'Start on Overview for the plain-English verdict, Apdex satisfaction score (0–1), what improved, what held steady, and what to watch.',
                },
                {
                  step: '02',
                  title: 'Compare Against Baselines',
                  desc: 'Select up to 4 prior runs in the top bar. Green ▼ deltas mean faster latency or fewer errors; red ▲ deltas highlight regressions.',
                },
                {
                  step: '03',
                  title: 'Click Any Row to Drill Down',
                  desc: 'Click any Application, Scenario, or Transaction row to open its slide-over drawer with live P95/TPS charts, child journeys, and errors.',
                },
                {
                  step: '04',
                  title: 'Filter, Share, or Export',
                  desc: 'Use the Global Filter Bar to include or exclude specific apps/scenarios/transactions, then click Share or HTML to send the exact view.',
                },
              ].map((card) => (
                <div
                  key={card.step}
                  className="rounded-md border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1"
                >
                  <span className="metric-num text-[10px] font-bold text-[#22D3EE]">STEP {card.step}</span>
                  <div className="text-xs font-semibold text-[#F9FAFB]">{card.title}</div>
                  <p className="text-[11px] leading-relaxed text-[#9CA3AF]">{card.desc}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Apdex Plain-English Scale & Dashboard Feature Cards */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Understanding Apdex (User Satisfaction Score)
              </h3>
              <p className="text-xs leading-relaxed text-[#D1D5DB]">
                <strong>Apdex</strong> converts response times and errors into a single <strong>0.00 to 1.00</strong> score representing how happy users are with application speed. Hover over the Apdex badge on Overview anytime for a quick reminder.
              </p>
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded border border-[#10B981]/35 bg-[#10B981]/10 px-2.5 py-1.5">
                  <div className="metric-num font-bold text-[#34D399]">0.94 – 1.00 · Excellent</div>
                  <div className="text-[10.5px] text-[#9CA3AF]">Fast, smooth experience for almost all users.</div>
                </div>
                <div className="rounded border border-[#06B6D4]/35 bg-[#06B6D4]/10 px-2.5 py-1.5">
                  <div className="metric-num font-bold text-[#22D3EE]">0.85 – 0.93 · Good</div>
                  <div className="text-[10.5px] text-[#9CA3AF]">Generally responsive with occasional minor waits.</div>
                </div>
                <div className="rounded border border-[#F59E0B]/35 bg-[#F59E0B]/10 px-2.5 py-1.5">
                  <div className="metric-num font-bold text-[#FBBF24]">0.70 – 0.84 · Fair</div>
                  <div className="text-[10.5px] text-[#9CA3AF]">Noticeable slowdowns on key user journeys.</div>
                </div>
                <div className="rounded border border-[#EF4444]/35 bg-[#EF4444]/10 px-2.5 py-1.5">
                  <div className="metric-num font-bold text-[#FCA5A5]">&lt; 0.70 · Poor</div>
                  <div className="text-[10.5px] text-[#9CA3AF]">Frequent sluggishness or errors; investigate before release.</div>
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Navigation, Filters, Themes &amp; Shortcuts
              </h3>
              <ul className="space-y-2 text-xs text-[#D1D5DB]">
                <li className="flex items-start gap-2">
                  <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#06B6D4]" />
                  <span>
                    <strong className="text-[#F9FAFB]">Hierarchical Drilldown:</strong> Click any row in <em>Applications</em>, <em>Scenarios</em>, or <em>Transactions</em> to inspect live timelines, then drill into child items and use <strong>← Back</strong> or <kbd className="rounded border border-[#374151] bg-[#0B0F19] px-1 text-[10px]">Esc</kbd> to close.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <Filter className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#06B6D4]" />
                  <span>
                    <strong className="text-[#F9FAFB]">Global Include / Exclude Filters:</strong> Narrow any tab to specific Apps, Scenarios, or Transactions. Every KPI, chart, and summary recalculates immediately.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <Palette className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#06B6D4]" />
                  <span>
                    <strong className="text-[#F9FAFB]">Dark &amp; Low-Glare Light Themes:</strong> Toggle <strong>Light / Dark</strong> in the top bar. Configure presets (<em>Cyber Slate</em>, <em>Obsidian Graphite</em>, <em>Midnight Indigo</em>, <em>Coastal Dusk</em>; <em>Soft Slate</em>, <em>Warm Stone</em>, <em>Sage Olive</em>) in <strong>Settings → General</strong>.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <Share2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#06B6D4]" />
                  <span>
                    <strong className="text-[#F9FAFB]">Share &amp; Offline HTML:</strong> Click <strong>Share</strong> for a deep link, <strong>PNG</strong> on any chart to copy an image, or <strong>HTML</strong> to download a single-file offline interactive report.
                  </span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: CHARTS & STUDIO GUIDE */}
      {subTab === 'charts' && (
        <div className="space-y-3">
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <BarChart3 className="h-3.5 w-3.5 text-[#06B6D4]" />
                9 Diagnostic Chart Tabs — When to Use Each
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    <th className="px-3.5 py-2 w-[24%]">Diagnostic Tab</th>
                    <th className="px-3.5 py-2 w-[38%]">What It Reveals</th>
                    <th className="px-3.5 py-2 w-[38%]">Pro Tip</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2937]/70">
                  {DIAGNOSTIC_GUIDE_ROWS.map((row) => (
                    <tr key={row.tab} className="hover:bg-[#1F2937]/40">
                      <td className="px-3.5 py-2 font-semibold text-[#22D3EE]">{row.tab}</td>
                      <td className="px-3.5 py-2 text-[#D1D5DB]">{row.purpose}</td>
                      <td className="px-3.5 py-2 text-[#9CA3AF]">{row.tip}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              <SlidersHorizontal className="h-3.5 w-3.5 text-[#06B6D4]" />
              Chart Studio &amp; Additional Charts Quick-Start (Admin)
            </h3>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 text-xs text-[#D1D5DB]">
              <div className="rounded border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1">
                <div className="font-semibold text-[#F9FAFB]">1. Drag Dimensions &amp; Measures</div>
                <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                  Drag <strong>Dimensions</strong> (Scenario, Transaction, Time Bucket, Response Time Bin, HTTP Status) and <strong>Measures</strong> (Elapsed, Latency, Connect, Download Time, TPS, Bytes, Active VUs) onto Columns, Rows, Color, or Filters.
                </p>
              </div>
              <div className="rounded border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1">
                <div className="font-semibold text-[#F9FAFB]">2. Tune Scales &amp; Overlays</div>
                <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                  Toggle <strong>Axes: Shared | Independent</strong> across multi-run panels, <strong>Measures: Combined</strong> to overlay same-unit metrics (e.g., Connect + TTFB + Download), and <strong>SLA Line</strong> to plot your P95 target.
                </p>
              </div>
              <div className="rounded border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1">
                <div className="font-semibold text-[#F9FAFB]">3. Publish to Additional Charts</div>
                <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                  Click <strong>Save to Additional Charts</strong> (or save a reusable Template). In <strong>Additional Charts</strong>, add written or AI-assisted observations, reorder cards, and toggle visibility in stakeholder &amp; Offline HTML reports.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: DATA SOURCES & REGISTRATION */}
      {subTab === 'sources' && (
        <div className="space-y-3">
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <Database className="h-3.5 w-3.5 text-[#06B6D4]" />
                Supported Performance Testing Tools &amp; Custom CSV Profiles
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    <th className="px-3.5 py-2 w-[22%]">Tool Preset</th>
                    <th className="px-3.5 py-2 w-[16%]">Extensions</th>
                    <th className="px-3.5 py-2 w-[16%]">Parser Mode</th>
                    <th className="px-3.5 py-2 w-[46%]">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2937]/70">
                  {SUPPORTED_TOOLS_ROWS.map((r) => (
                    <tr key={r.tool} className="hover:bg-[#1F2937]/40">
                      <td className="px-3.5 py-2 font-semibold text-[#F9FAFB]">{r.tool}</td>
                      <td className="metric-num px-3.5 py-2 text-[#22D3EE]">{r.ext}</td>
                      <td className="px-3.5 py-2 text-[#A5B4FC]">{r.mode}</td>
                      <td className="px-3.5 py-2 text-[#D1D5DB]">{r.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Filename Auto-Fill &amp; Manual Metadata Fallback
              </h3>
              <p className="text-xs text-[#D1D5DB]">
                Files matching the 5-segment naming pattern auto-fill Project, Test Type, App Name, and Build ID:
              </p>
              <code className="block rounded border border-[#1F2937] bg-[#0B0F19] px-3 py-2 font-mono text-[11px] text-[#22D3EE]">
                &lt;Project&gt;_&lt;TestType&gt;_&lt;AppName&gt;_&lt;BuildId&gt;_&lt;Timestamp&gt;.csv
              </code>
              <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                Non-standard filenames (e.g., <code className="text-[#D1D5DB]">k6-output.csv</code> or <code className="text-[#D1D5DB]">simulation.log</code>) are also supported — Perf-Delta automatically reveals <strong>Manual Run Metadata</strong> inputs in <strong>Register Run</strong> and <strong>Settings → Manage Runs</strong>. <code className="text-[#D1D5DB]">BuildId</code> / <code className="text-[#D1D5DB]">runId</code> accepts <strong>alphanumeric</strong> values (e.g., <code className="text-[#D1D5DB]">RC1</code>, <code className="text-[#D1D5DB]">GH-1042</code>); avoid <code className="text-[#D1D5DB]">_</code> in auto-parsed filenames and URL-reserved characters (<code className="text-[#D1D5DB]">/ ? # %</code>). Use <strong>Settings → Data Sources → Inspect Sample File</strong> to auto-detect headers for custom tools.
              </p>
            </div>

            <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <Terminal className="h-3.5 w-3.5 text-[#06B6D4]" />
                CLI / CI Registration Commands
              </h3>
              {[
                {
                  id: 'ps-auto',
                  label: 'PowerShell (Auto-Detect · 5-segment filename)',
                  cmd: '.\\register.ps1 -rawResultsFolder "C:\\Results\\10008" -toolType auto',
                },
                {
                  id: 'ps-meta',
                  label: 'PowerShell (Non-standard filename · Manual metadata)',
                  cmd: '.\\register.ps1 -rawResultsFolder "C:\\Results\\simulation.log" -toolType auto -projectName "Shop" -testName "PeakLoad" -appName "Web" -runId "RC1-1010"',
                },
                {
                  id: 'node-ci',
                  label: 'Cross-Platform Node.js CLI (Linux / macOS / Windows CI)',
                  cmd: 'node dashboard-api/register-cli.js --folder="./results/k6-output.csv" --tool=auto --projectName="Shop" --testName="PeakLoad" --appName="API" --runId="GH-1042" --replaceExisting',
                },
                {
                  id: 'curl-ci',
                  label: 'Remote CI Upload via HTTP API (curl · Ephemeral Runners)',
                  cmd: 'curl -sf -c /tmp/pd.cookie -H "Content-Type: application/json" -d \'{"username":"admin","password":"\'"$PERF_DELTA_PASS"\'"}\' "$PERF_DELTA_URL/api/auth/login" >/dev/null && curl -sf -b /tmp/pd.cookie -F "files=@results.csv" -F "toolType=auto" -F "projectName=Shop" -F "testName=PeakLoad" -F "appName=API" -F "runId=GH-1042" -F "replaceExisting=true" "$PERF_DELTA_URL/api/runs/register"',
                },
              ].map((item) => (
                <div key={item.id} className="space-y-1">
                  <div className="flex items-center justify-between text-[10.5px] text-[#9CA3AF]">
                    <span>{item.label}</span>
                    <button
                      type="button"
                      onClick={() => copyCommand(item.id, item.cmd)}
                      className="inline-flex items-center gap-1 text-[#22D3EE] hover:underline"
                    >
                      {copiedCmd === item.id ? <Check className="h-3 w-3 text-[#10B981]" /> : <Copy className="h-3 w-3" />}
                      {copiedCmd === item.id ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="overflow-x-auto rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 font-mono text-[10.5px] text-[#D1D5DB]">
                    {item.cmd}
                  </pre>
                </div>
              ))}
            </div>
          </div>

          {/* CI/CD Integration Patterns */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-4 space-y-2.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              <Terminal className="h-3.5 w-3.5 text-[#06B6D4]" />
              CI/CD Pipeline Integration Patterns (GitHub Actions · GitLab CI · Azure DevOps · Jenkins)
            </h3>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 text-xs text-[#D1D5DB]">
              <div className="rounded border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1">
                <div className="font-semibold text-[#F9FAFB]">1. Remote HTTP Upload (Recommended)</div>
                <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                  Best for ephemeral cloud runners. Store Admin credentials in CI secrets, call <code className="text-[#D1D5DB]">POST /api/auth/login</code>, then upload via <code className="text-[#D1D5DB]">POST /api/runs/register</code>. No shared filesystem needed and safe for concurrent jobs.
                </p>
              </div>
              <div className="rounded border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1">
                <div className="font-semibold text-[#F9FAFB]">2. Direct Node CLI (Self-Hosted)</div>
                <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                  Run <code className="text-[#D1D5DB]">node dashboard-api/register-cli.js</code> directly on Linux/Windows runners that mount <code className="text-[#D1D5DB]">Performance_Vault.db</code>. Exits <code className="text-[#D1D5DB]">0</code> on success, <code className="text-[#D1D5DB]">1</code> on error; pass <code className="text-[#D1D5DB]">--replaceExisting</code> for safe retries.
                </p>
              </div>
              <div className="rounded border border-[#1F2937] bg-[#0B0F19]/60 p-3 space-y-1">
                <div className="font-semibold text-[#F9FAFB]">3. SLA Gating &amp; Report Links</div>
                <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
                  After upload, query the public <code className="text-[#D1D5DB]">GET /api/runs</code> endpoint to check <code className="text-[#D1D5DB]">overallStatus</code> (<code className="text-[#34D399]">PASSED</code> / <code className="text-[#FBBF24]">DEGRADED</code> / <code className="text-[#FCA5A5]">FAILED</code>) and post <code className="text-[#22D3EE]">/?run=&lt;id&gt;</code> into PR comments or Slack/Teams.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: FAQ & TROUBLESHOOTING */}
      {subTab === 'faq' && (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
          <div className="border-b border-[#1F2937] px-3.5 py-2.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              <HelpCircle className="h-3.5 w-3.5 text-[#06B6D4]" />
              Frequently Asked Questions &amp; Troubleshooting
            </h3>
          </div>
          <div className="divide-y divide-[#1F2937]/70">
            {FAQ_ITEMS.map((item, idx) => {
              const isOpen = openFaqIdx === idx;
              return (
                <div key={item.q}>
                  <button
                    type="button"
                    onClick={() => setOpenFaqIdx(isOpen ? null : idx)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs font-semibold text-[#F9FAFB] hover:bg-[#1F2937]/40 transition-colors"
                  >
                    <span>{item.q}</span>
                    {isOpen ? (
                      <ChevronDown className="h-4 w-4 shrink-0 text-[#22D3EE]" />
                    ) : (
                      <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF]" />
                    )}
                  </button>
                  {isOpen && (
                    <div className="bg-[#0B0F19]/50 px-4 py-3 text-xs leading-relaxed text-[#D1D5DB] border-t border-[#1F2937]/50">
                      {item.a}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 5: PERFORMANCE GLOSSARY */}
      {subTab === 'glossary' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-[#1F2937] bg-[#111827] p-0.5 text-xs">
              {CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setCategory(c.id)}
                  className={`rounded px-2.5 py-1 font-medium transition-colors ${
                    category === c.id
                      ? 'bg-[#06B6D4]/20 text-[#22D3EE]'
                      : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search glossary terms..."
                className="w-60 rounded-md border border-[#1F2937] bg-[#111827] py-1 pl-8 pr-2.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
              />
            </div>
          </div>

          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <BookOpen className="h-3.5 w-3.5 text-[#06B6D4]" />
                Performance Engineering Glossary &amp; Methodology
              </h3>
              <span className="metric-num text-[11px] text-[#9CA3AF]">
                {filteredGlossary.length} of {GLOSSARY_ENTRIES.length} terms
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    <th className="px-3.5 py-2 w-[22%]">Term / Metric</th>
                    <th className="px-3.5 py-2 w-[16%]">Category</th>
                    <th className="px-3.5 py-2 w-[24%]">Formula / Derivation</th>
                    <th className="px-3.5 py-2 w-[38%]">Engineering Interpretation</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2937]/70">
                  {filteredGlossary.map((item) => (
                    <tr key={item.term} className="hover:bg-[#1F2937]/40">
                      <td className="px-3.5 py-2.5 align-top font-semibold text-[#F9FAFB]">
                        {item.term}
                      </td>
                      <td className="px-3.5 py-2.5 align-top">
                        <span className="inline-block rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
                          {item.category}
                        </span>
                      </td>
                      <td className="metric-num px-3.5 py-2.5 align-top text-[11px] text-[#A5B4FC] break-words">
                        {item.formula}
                      </td>
                      <td className="px-3.5 py-2.5 align-top leading-relaxed text-[#D1D5DB]">
                        {item.interpretation}
                      </td>
                    </tr>
                  ))}
                  {filteredGlossary.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-4 py-8 text-center text-xs text-[#9CA3AF]">
                        No glossary terms match your search.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
