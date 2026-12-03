/**
 * Perf-Delta Single-Port Backend Server (`dashboard-api/server.js`)
 *
 * Serves BOTH the built React dashboard (`dashboard-ui/dist/`) and the REST API (`/api/*`)
 * on a single LAN-accessible port (default `:8080`, bound to `0.0.0.0`).
 *
 * Major sections in this file:
 *  1. Config & SLA YAML Loader (`loadConfig`, `getRtThreshold`, Apdex helpers)
 *  2. DuckDB Fast-Path Reader (`fetchRunsFromAggTables` — reads 6 pre-aggregated `agg_*` tables)
 *  3. DuckDB Raw Fallback Reader (`fetchRunsFromDuckDB` — computes metrics if `agg_*` missing)
 *  4. Authentication & Admin RBAC (`scryptSync` + `timingSafeEqual` + `HttpOnly` session cookies)
 *  5. Runs, Scoped Time-Series, CSV Registration (`multer` + `ingest.js`) & Cascading Run Delete
 *  6. Persisted AI Executive Summaries (Gemini & Planit Amplify + DuckDB `ai_summaries` table)
 *  7. Live YAML Settings API (`GET/PUT /api/settings` with masked secrets & atomic YAML writes)
 *  8. Read-Only DuckDB SQL Explorer (`GET /api/db/schema`, `POST /api/db/query`)
 *  9. Single-Port Static UI Hosting & Startup LAN URL Banner
 */
import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import multer from 'multer';
import { parseCsvFilename, registerCsvFiles } from './ingest.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.DASHBOARD_API_PORT || process.env.PORT || 8080);
const HOST = process.env.DASHBOARD_HOST || '0.0.0.0';
const UI_DIST_DIR = path.join(PROJECT_ROOT, 'dashboard-ui', 'dist');

let DuckDBInstance = null;
try {
  const duckdbMod = await import('@duckdb/node-api');
  DuckDBInstance = duckdbMod.DuckDBInstance;
} catch (err) {
  console.warn('[dashboard-api] @duckdb/node-api unavailable, will use vault-runs.json fallback:', err.message);
}

function loadConfig() {
  const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
  const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};

  const rawDb = cfg.database_path && String(cfg.database_path).trim()
    ? String(cfg.database_path).trim()
    : 'Data/Performance_Vault.db';
  const dbPath = path.isAbsolute(rawDb) ? rawDb : path.resolve(PROJECT_ROOT, rawDb);

  const rawSla = cfg.sla_file_path && String(cfg.sla_file_path).trim()
    ? String(cfg.sla_file_path).trim()
    : 'SLA/performance-sla.yaml';
  const slaPath = path.isAbsolute(rawSla) ? rawSla : path.resolve(PROJECT_ROOT, rawSla);
  const slaCfg = fs.existsSync(slaPath) ? yaml.load(fs.readFileSync(slaPath, 'utf8')) || {} : {};

  const showOverallStatus = slaCfg?.show_overall_status !== false;
  const rtCfg = slaCfg?.response_time_sla || {};
  const rtEnabled = rtCfg.enabled !== false;
  const rtMetric = String(rtCfg.metric || 'p95').toLowerCase() === 'p90' ? 'p90' : 'p95';
  const defaultP95Sla = Number(rtCfg.default_threshold) || 3000;
  const rtTolerancePct = Number(rtCfg.tolerance_pct) || 0;
  const rtOverrides = Array.isArray(rtCfg.overrides)
    ? rtCfg.overrides
        .filter((o) => o && o.label && o.threshold != null)
        .map((o) => ({ label: String(o.label), threshold: Number(o.threshold) }))
    : [];

  const rules = Array.isArray(slaCfg?.sla_rules) ? slaCfg.sla_rules : [];
  const erRule = rules.find((r) => r.metric === 'error_rate');
  const tpsRule = rules.find((r) => r.metric === 'throughput');
  const vuRule = rules.find((r) => r.metric === 'total_users');

  const errorEnabled = erRule ? erRule.enabled !== false : false;
  const defaultErrorSla = erRule && erRule.threshold != null ? Number(erRule.threshold) : 1.0;
  const tpsEnabled = tpsRule ? tpsRule.enabled !== false : false;
  const tpsTarget = tpsRule && tpsRule.threshold != null ? Number(tpsRule.threshold) : 10.0;
  const vuEnabled = vuRule ? vuRule.enabled !== false : false;
  const vuTarget = vuRule && vuRule.threshold != null ? Number(vuRule.threshold) : 100;

  const excludedLabels = Array.isArray(cfg.label_exclusions)
    ? cfg.label_exclusions.map(String)
    : [];
  const includedLabels = Array.isArray(cfg.label_inclusions)
    ? cfg.label_inclusions.map((s) => String(s).trim()).filter(Boolean)
    : [];

  return {
    dbPath,
    excludedLabels,
    includedLabels,
    sla: {
      showOverallStatus,
      rtEnabled,
      rtMetric,
      defaultP95Sla,
      rtTolerancePct,
      rtOverrides,
      errorEnabled,
      defaultErrorSla,
      tpsEnabled,
      tpsTarget,
      vuEnabled,
      vuTarget,
    },
  };
}

/**
 * Resolves the effective Response Time SLA threshold (ms) for a transaction label.
 * Uses longest-prefix matching against `SLA/performance-sla.yaml` overrides so a
 * specific override (e.g. `MyMSD_003_Login`) always wins over a shorter prefix (`MyMSD`).
 */
function getRtThreshold(label, sla) {
  if (!sla.rtOverrides || sla.rtOverrides.length === 0) return sla.defaultP95Sla;
  const str = String(label || '');
  let best = null;
  for (const ov of sla.rtOverrides) {
    if (str.startsWith(ov.label)) {
      if (!best || ov.label.length > best.label.length) {
        best = ov;
      }
    }
  }
  return best ? best.threshold : sla.defaultP95Sla;
}

function getApdexRating(score) {
  if (score >= 0.94) return 'Excellent';
  if (score >= 0.85) return 'Good';
  if (score >= 0.70) return 'Fair';
  if (score >= 0.50) return 'Poor';
  return 'Unacceptable';
}

function toNum(v, fallback = 0) {
  if (v === null || v === undefined) return fallback;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toIso(val) {
  if (!val) return new Date(0).toISOString();
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object' && 'micros' in val) {
    return new Date(Number(val.micros) / 1000).toISOString();
  }
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function formatHms(isoStr) {
  const d = new Date(isoStr);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

async function queryAll(conn, sql) {
  const reader = await conn.runAndReadAll(sql);
  return reader.getRowObjects();
}

function buildSqlThresholdExpr(sla) {
  if (!sla.rtOverrides || sla.rtOverrides.length === 0) {
    return String(sla.defaultP95Sla);
  }
  const sorted = [...sla.rtOverrides].sort((a, b) => b.label.length - a.label.length);
  const cases = sorted
    .map((ov) => `WHEN CAST(label AS VARCHAR) LIKE '${ov.label.replace(/'/g, "''")}%' THEN ${ov.threshold}`)
    .join(' ');
  return `CASE ${cases} ELSE ${sla.defaultP95Sla} END`;
}

// BlazeMeter Parallel Controller rows wrap child requests and double-count latency/errors;
// always exclude them across ingestion, aggregation, endpoints, and error rollups.
const HARDCODED_EXCLUDED_SUBSTRINGS = ['bzm - parallel controller'];

function isExcludedLabel(label, exclSet) {
  const s = String(label || '').trim();
  if (exclSet.has(s)) return true;
  const lower = s.toLowerCase();
  return HARDCODED_EXCLUDED_SUBSTRINGS.some((sub) => lower.includes(sub));
}

/**
 * Builds a DuckDB SQL `AND (...)` clause for `label_inclusions`.
 * - Entries wrapped in `/pattern/` (optional `i` flag) match via `REGEXP_MATCHES`.
 * - Plain entries match case-insensitively by starts-with prefix (which also matches exact names).
 */
function buildInclusionSqlClause(includedLabels) {
  if (!Array.isArray(includedLabels) || includedLabels.length === 0) return '';
  const parts = [];
  for (const raw of includedLabels) {
    const rule = String(raw || '').trim();
    if (!rule) continue;
    const rxMatch = rule.match(/^\/(.+)\/([a-z]*)$/i);
    if (rxMatch) {
      const pattern = rxMatch[1].replace(/'/g, "''");
      const caseInsensitive = rxMatch[2].toLowerCase().includes('i');
      parts.push(
        caseInsensitive
          ? `REGEXP_MATCHES(LOWER(TRIM(CAST(label AS VARCHAR))), LOWER('${pattern}'))`
          : `REGEXP_MATCHES(TRIM(CAST(label AS VARCHAR)), '${pattern}')`
      );
    } else {
      const escaped = rule
        .toLowerCase()
        .replace(/'/g, "''")
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_');
      parts.push(`LOWER(TRIM(CAST(label AS VARCHAR))) LIKE '${escaped}%' ESCAPE '\\'`);
    }
  }
  return parts.length > 0 ? ` AND (${parts.join(' OR ')})` : '';
}

const AGG_TABLES = [
  'agg_run_summary',
  'agg_timeseries',
  'agg_app_summary',
  'agg_scenario_summary',
  'agg_endpoint_summary',
  'agg_error_details',
];

async function fetchRunsFromAggTables(conn, dbPath, excludedLabels, sla) {
  const exclSet = new Set(excludedLabels.map(String));
  const summaryRows = await queryAll(conn, `
    SELECT * FROM agg_run_summary
    ORDER BY sequence_num DESC
    LIMIT 25
  `);
  if (summaryRows.length === 0) return null;

  const runIds = summaryRows.map((r) => `'${String(r.run_id).replace(/'/g, "''")}'`).join(', ');
  const [allTs, allApps, allScens, allEps, allErrs] = await Promise.all([
    queryAll(conn, `SELECT * FROM agg_timeseries WHERE run_id IN (${runIds}) ORDER BY run_id, bucket_ts ASC`),
    queryAll(conn, `SELECT * FROM agg_app_summary WHERE run_id IN (${runIds}) ORDER BY samples DESC`),
    queryAll(conn, `SELECT * FROM agg_scenario_summary WHERE run_id IN (${runIds}) ORDER BY samples DESC`),
    queryAll(conn, `SELECT * FROM agg_endpoint_summary WHERE run_id IN (${runIds}) ORDER BY p95_ms DESC`),
    queryAll(conn, `SELECT * FROM agg_error_details WHERE run_id IN (${runIds}) ORDER BY error_count DESC`),
  ]);

  const groupByRun = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const k = String(row.run_id);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(row);
    }
    return map;
  };

  const tsByRun = groupByRun(allTs);
  const appsByRun = groupByRun(allApps);
  const scensByRun = groupByRun(allScens);
  const epsByRun = groupByRun(allEps);
  const errsByRun = groupByRun(allErrs);

  const runs = [];
  for (const r of summaryRows) {
    const rid = String(r.run_id);
    const durSecs = Math.max(toNum(r.duration_secs, 1), 1);
    const bucketSecs = Math.max(toNum(r.bucket_secs, 60), 1);
    const totalSamples = toNum(r.total_samples, 0);
    const failedSamples = toNum(r.failed_samples, 0);
    const peakVUs = toNum(r.peak_vus, 1);

    const tsRows = tsByRun.get(rid) || [];
    const tsVus = tsRows.map((t) => toNum(t.active_vus, 1));
    const maxTsVu = Math.max(...tsVus, 1);
    const steadyThreshold = maxTsVu * 0.88;
    const firstSteadyIdx = tsVus.findIndex((v) => v >= steadyThreshold);
    let lastSteadyIdx = tsVus.length - 1;
    for (let i = tsVus.length - 1; i >= 0; i--) {
      if (tsVus[i] >= steadyThreshold) {
        lastSteadyIdx = i;
        break;
      }
    }

    const timeSeries = tsRows.map((t, idx) => {
      const iso = toIso(t.bucket_ts);
      const samples = toNum(t.samples, 1);
      const vus = toNum(t.active_vus, 1);
      let phase = 'steady';
      if (firstSteadyIdx > 0 && idx < firstSteadyIdx) phase = 'ramp-up';
      else if (lastSteadyIdx < tsRows.length - 1 && idx > lastSteadyIdx) phase = 'ramp-down';
      return {
        timestamp: formatHms(iso),
        isoTimestamp: iso,
        epochMs: Date.parse(iso),
        vus,
        throughput: Number((samples / bucketSecs).toFixed(2)),
        avg: toNum(t.avg_ms),
        p90: toNum(t.p90_ms),
        p95: toNum(t.p95_ms),
        p99: toNum(t.p99_ms),
        errorCount: toNum(t.errors, 0),
        errorRate: Number(((toNum(t.errors) / Math.max(samples, 1)) * 100).toFixed(2)),
        phase,
      };
    });

    const rawEpRows = (epsByRun.get(rid) || []).filter((e) => !isExcludedLabel(e.endpoint, exclSet));
    const endpoints = rawEpRows.map((e) => {
      const samples = toNum(e.samples, 1);
      const epName = String(e.endpoint);
      const slaThreshold = getRtThreshold(epName, sla);
      const tolBand = slaThreshold * (1 + sla.rtTolerancePct / 100);
      const actualRt = sla.rtMetric === 'p90' ? toNum(e.p90_ms) : toNum(e.p95_ms);
      const errPct = Number(((toNum(e.errors) / Math.max(samples, 1)) * 100).toFixed(2));
      return {
        endpoint: epName,
        appName: String(e.app_name),
        scenario: String(e.scenario_name),
        samples,
        avg: toNum(e.avg_ms),
        p90: toNum(e.p90_ms),
        p95: toNum(e.p95_ms),
        p99: toNum(e.p99_ms),
        max: toNum(e.max_ms),
        throughput: Number((samples / durSecs).toFixed(2)),
        errorPct: errPct,
        slaP95Ms: slaThreshold,
        rtBreached: sla.rtEnabled ? actualRt > tolBand : false,
        errorBreached: sla.errorEnabled ? errPct > sla.defaultErrorSla : false,
      };
    });

    // Compute Apdex dynamically from pre-aggregated endpoints + SLA overrides
    let apSat = 0;
    let apTol = 0;
    let apFru = 0;
    for (const ep of endpoints) {
      const errs = Math.round((ep.errorPct / 100) * ep.samples);
      const ok = Math.max(0, ep.samples - errs);
      apFru += errs;
      if (ep.p95 <= ep.slaP95Ms) apSat += ok;
      else if (ep.p95 <= 4 * ep.slaP95Ms) apTol += ok;
      else apFru += ok;
    }
    const apTot = Math.max(apSat + apTol + apFru, 1);
    const apScore = Number(((apSat + 0.5 * apTol) / apTot).toFixed(2));

    const apps = (appsByRun.get(rid) || []).map((a) => {
      const samples = toNum(a.samples, 1);
      const errors = toNum(a.errors, 0);
      const appName = String(a.app_name);
      const appEps = endpoints.filter((ep) => ep.appName === appName);
      let s = 0, t = 0, f = 0;
      for (const ep of appEps) {
        const errs = Math.round((ep.errorPct / 100) * ep.samples);
        const ok = Math.max(0, ep.samples - errs);
        f += errs;
        if (ep.p95 <= ep.slaP95Ms) s += ok;
        else if (ep.p95 <= 4 * ep.slaP95Ms) t += ok;
        else f += ok;
      }
      const tot = Math.max(s + t + f, 1);
      const score = Number(((s + 0.5 * t) / tot).toFixed(2));
      return {
        appName,
        samples,
        peakVUs: toNum(a.peak_vus, 1),
        throughput: Number((samples / durSecs).toFixed(2)),
        avg: toNum(a.avg_ms),
        p90: toNum(a.p90_ms),
        p95: toNum(a.p95_ms),
        p99: toNum(a.p99_ms),
        errors,
        errorPct: Number(((errors / Math.max(samples, 1)) * 100).toFixed(2)),
        apdexScore: score,
        apdexRating: getApdexRating(score),
      };
    });

    const scenarios = (scensByRun.get(rid) || []).map((s) => {
      const samples = toNum(s.samples, 1);
      const errors = toNum(s.errors, 0);
      const appName = String(s.app_name);
      const scenName = String(s.scenario_name);
      const scenEps = endpoints.filter((ep) => ep.appName === appName && ep.scenario === scenName);
      return {
        appName,
        scenario: scenName,
        samples,
        throughput: Number((samples / durSecs).toFixed(2)),
        avg: toNum(s.avg_ms),
        p90: toNum(s.p90_ms),
        p95: toNum(s.p95_ms),
        p99: toNum(s.p99_ms),
        errors,
        errorPct: Number(((errors / Math.max(samples, 1)) * 100).toFixed(2)),
        passedLabels: scenEps.filter((ep) => !ep.rtBreached).length,
        totalLabels: scenEps.length,
      };
    });

    const rawErrRows = (errsByRun.get(rid) || []).filter((d) => !isExcludedLabel(d.endpoint, exclSet));
    // Detailed Error & URL Drilldown stays at sub-sampler level (unaffected by global include/exclude filters,
    // excluding only hardcoded bzm - Parallel Controller and JMeter Transaction Controller container rows).
    const unfilteredErrRows = (errsByRun.get(rid) || []).filter(
      (d) => !String(d.endpoint || '').trim().toLowerCase().includes('bzm - parallel controller')
    );
    const nonContainer = unfilteredErrRows.filter(
      (d) => !/^Number of samples in transaction/i.test(String(d.response_message || ''))
    );
    const finalDet = nonContainer.length > 0 ? nonContainer : unfilteredErrRows;

    const errorDetails = finalDet.slice(0, 60).map((d) => ({
      appName: String(d.app_name || ''),
      scenario: String(d.scenario_name || ''),
      endpoint: String(d.endpoint || ''),
      url: d.url && String(d.url).trim() && String(d.url).trim().toLowerCase() !== 'null' ? String(d.url).trim() : '',
      responseCode: String(d.response_code || 'Non-HTTP'),
      responseMessage: String(d.response_message || 'No error message recorded'),
      failureMessage: d.failure_message && String(d.failure_message).trim() && String(d.failure_message).trim().toLowerCase() !== 'null' ? String(d.failure_message).trim() : '',
      count: toNum(d.error_count, 0),
    }));

    // Roll up httpErrors and assertionFailures from pre-aggregated errorDetails
    const codeMap = new Map();
    const afMap = new Map();
    for (const d of rawErrRows) {
      const cnt = toNum(d.error_count, 0);
      const code = String(d.response_code || 'ERR');
      const curC = codeMap.get(code) || { code, label: String(d.response_message || 'Error'), count: 0 };
      curC.count += cnt;
      codeMap.set(code, curC);

      const fm = d.failure_message && String(d.failure_message).trim() && String(d.failure_message).trim().toLowerCase() !== 'null'
        ? String(d.failure_message).trim()
        : 'Non-2xx HTTP Status / Request Failed';
      const curA = afMap.get(fm) || { assertion: fm, endpoint: String(d.endpoint || ''), count: 0 };
      curA.count += cnt;
      afMap.set(fm, curA);
    }
    const errList = [...codeMap.values()].sort((a, b) => b.count - a.count).slice(0, 15);
    const errSum = Math.max(errList.reduce((acc, x) => acc + x.count, 0), 1);
    const httpErrors = errList.map((x) => ({
      ...x,
      percentage: Number(((x.count / errSum) * 100).toFixed(1)),
    }));
    const assertionFailures = [...afMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
      .map((x, idx) => ({
        id: `vault-assert-${idx + 1}`,
        assertion: x.assertion,
        endpoint: x.endpoint,
        count: x.count,
        severity: x.count >= 20 ? 'critical' : 'warning',
      }));

    // Recalculate clean totals excluding hardcoded/configured labels
    const cleanTotalSamples = endpoints.length > 0
      ? endpoints.reduce((acc, ep) => acc + ep.samples, 0)
      : totalSamples;
    const cleanFailedSamples = rawErrRows.reduce((acc, d) => acc + toNum(d.error_count, 0), 0);

    runs.push({
      id: `vault-jmeter-${rid}`,
      name: `${r.project_name} - ${r.test_name} #${rid}`,
      source: 'duckdb-vault',
      tool: 'JMETER',
      environment: 'VAULT · AGG',
      startedAt: toIso(r.start_time),
      endedAt: toIso(r.end_time),
      durationMinutes: Math.max(Number((durSecs / 60).toFixed(1)), 0.1),
      sla: {
        p95Ms: sla.defaultP95Sla,
        errorRatePct: sla.defaultErrorSla,
        rtEnabled: sla.rtEnabled,
        rtMetric: sla.rtMetric,
        tolerancePct: sla.rtTolerancePct,
        errorEnabled: sla.errorEnabled,
        tpsEnabled: sla.tpsEnabled,
        tpsTarget: sla.tpsTarget,
        vuEnabled: sla.vuEnabled,
        vuTarget: sla.vuTarget,
        showOverallStatus: sla.showOverallStatus,
      },
      summary: {
        peakVUs,
        avgThroughputRps: Number((cleanTotalSamples / durSecs).toFixed(2)),
        p90ResponseTimeMs: toNum(r.p90_rt),
        p95ResponseTimeMs: toNum(r.p95_rt),
        errorRatePct: Number(((cleanFailedSamples / Math.max(cleanTotalSamples, 1)) * 100).toFixed(2)),
        totalRequests: cleanTotalSamples,
        failedRequests: cleanFailedSamples,
      },
      apdex: {
        score: apScore,
        rating: getApdexRating(apScore),
        satisfied: apSat,
        tolerating: apTol,
        frustrated: apFru,
        total: apSat + apTol + apFru,
        satisfiedPct: Number(((apSat / apTot) * 100).toFixed(1)),
        toleratingPct: Number(((apTol / apTot) * 100).toFixed(1)),
        frustratedPct: Number(((apFru / apTot) * 100).toFixed(1)),
      },
      apps,
      scenarios,
      timeSeries,
      endpoints,
      httpErrors,
      assertionFailures,
      errorDetails,
    });
  }

  return {
    mode: 'live-duckdb-agg',
    generatedAt: new Date().toISOString(),
    vaultPath: path.basename(dbPath),
    runs,
  };
}

async function fetchRunsFromDuckDB() {
  const { dbPath, excludedLabels, includedLabels, sla } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return null;
  }

  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const conn = await instance.connect();

  try {
    const tableRows = await queryAll(conn, 'SHOW TABLES');
    const availableTables = tableRows.map((r) => String(r.name));

    // Fast-path: use pre-aggregated tables when no global label inclusions are active.
    // When `label_inclusions` is set, run exact SQL filtering on `performance_history` so
    // KPIs, P95, TPS, Apdex, time-series, apps, scenarios, and errors reflect only included labels.
    if (includedLabels.length === 0 && AGG_TABLES.every((t) => availableTables.includes(t))) {
      const aggPayload = await fetchRunsFromAggTables(conn, dbPath, excludedLabels, sla);
      if (aggPayload && aggPayload.runs.length > 0) {
        return aggPayload;
      }
    }
    const candidateTables = ['performance_history', 'performance_history_jmeter', 'performance_history_neoload']
      .filter((t) => availableTables.includes(t));

    const hardcodedSql = HARDCODED_EXCLUDED_SUBSTRINGS
      .map((s) => ` AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%${s.replace(/'/g, "''")}%'`)
      .join('');
    const inclSql = buildInclusionSqlClause(includedLabels);
    const exclSql = (excludedLabels.length > 0
      ? ` AND label NOT IN (${excludedLabels.map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')})`
      : '') + hardcodedSql + inclSql;

    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const thresholdExpr = buildSqlThresholdExpr(sla);
    const runs = [];

    for (const tbl of candidateTables) {
      const toolLabel = tbl.includes('neoload') ? 'NEOLOAD' : 'JMETER';
      const colRows = await queryAll(conn, `DESCRIBE ${tbl}`);
      const cols = new Set(colRows.map((c) => String(c.column_name)));

      const vuExpr = cols.has('allThreads') && cols.has('thread_group') && cols.has('threadName')
        ? "GREATEST(COALESCE(MAX(TRY_CAST(allThreads AS INTEGER)), 0), COUNT(DISTINCT CONCAT(thread_group, '|', threadName)))"
        : cols.has('threadName')
          ? 'GREATEST(COUNT(DISTINCT threadName), 1)'
          : '1';

      const appExpr = cols.has('app_name')
        ? "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'DefaultApp')"
        : "'DefaultApp'";

      const scenarioExpr = cols.has('thread_group')
        ? "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')"
        : cols.has('threadName')
          ? "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(threadName AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')"
          : "'Default Scenario'";

      const summaryRows = await queryAll(conn, `
        SELECT
          CAST(run_id AS VARCHAR) AS run_id,
          MAX(sequence_num) AS sequence_num,
          FIRST(project_name) AS project_name,
          FIRST(test_name) AS test_name,
          MIN(timestamp) AS start_time,
          MAX(timestamp) AS end_time,
          GREATEST(date_diff('milliseconds', MIN(timestamp), MAX(timestamp)) / 1000.0, 1.0) AS duration_secs,
          ${vuExpr} AS peak_vus,
          COUNT(*) AS total_samples,
          SUM(CASE WHEN ${isPassExpr} THEN 1 ELSE 0 END) AS passed_samples,
          SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS failed_samples,
          ROUND(AVG(elapsed), 1) AS avg_rt,
          ROUND(QUANTILE_CONT(elapsed, 0.90), 1) AS p90_rt,
          ROUND(QUANTILE_CONT(elapsed, 0.95), 1) AS p95_rt,
          ROUND(QUANTILE_CONT(elapsed, 0.99), 1) AS p99_rt,
          SUM(CASE WHEN (${isPassExpr}) AND elapsed <= (${thresholdExpr}) THEN 1 ELSE 0 END) AS apdex_satisfied,
          SUM(CASE WHEN (${isPassExpr}) AND elapsed > (${thresholdExpr}) AND elapsed <= (4 * (${thresholdExpr})) THEN 1 ELSE 0 END) AS apdex_tolerating,
          SUM(CASE WHEN NOT (${isPassExpr}) OR elapsed > (4 * (${thresholdExpr})) THEN 1 ELSE 0 END) AS apdex_frustrated
        FROM ${tbl}
        WHERE 1=1 ${exclSql}
        GROUP BY run_id
        ORDER BY sequence_num DESC
        LIMIT 25
      `);

      for (const r of summaryRows) {
        const rid = String(r.run_id);
        const ridEsc = rid.replace(/'/g, "''");
        const durSecs = Math.max(toNum(r.duration_secs, 1), 1);
        const bucketSecs = durSecs <= 180 ? 5 : durSecs <= 600 ? 15 : durSecs <= 1800 ? 30 : 60;
        const totalSamples = toNum(r.total_samples, 0);
        const failedSamples = toNum(r.failed_samples, 0);
        const peakVUs = toNum(r.peak_vus, 1);

        const tsRows = await queryAll(conn, `
          SELECT
            to_timestamp(FLOOR(epoch(timestamp) / ${bucketSecs}) * ${bucketSecs}) AS bucket_ts,
            ${vuExpr} AS active_vus,
            COUNT(*) AS samples,
            SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS errors,
            ROUND(AVG(elapsed), 1) AS avg_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.90), 1) AS p90_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.95), 1) AS p95_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.99), 1) AS p99_ms
          FROM ${tbl}
          WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' ${exclSql}
          GROUP BY 1
          ORDER BY 1 ASC
        `);

        const epRows = await queryAll(conn, `
          SELECT
            ${appExpr} AS app_name,
            ${scenarioExpr} AS scenario_name,
            CAST(label AS VARCHAR) AS endpoint,
            COUNT(*) AS samples,
            ROUND(AVG(elapsed), 1) AS avg_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.90), 1) AS p90_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.95), 1) AS p95_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.99), 1) AS p99_ms,
            ROUND(MAX(elapsed), 1) AS max_ms,
            SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS errors
          FROM ${tbl}
          WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' ${exclSql}
          GROUP BY 1, 2, 3
          ORDER BY p95_ms DESC
        `);

        const appRows = await queryAll(conn, `
          SELECT
            ${appExpr} AS app_name,
            COUNT(*) AS samples,
            ${vuExpr} AS peak_vus,
            ROUND(AVG(elapsed), 1) AS avg_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.90), 1) AS p90_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.95), 1) AS p95_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.99), 1) AS p99_ms,
            SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS errors,
            SUM(CASE WHEN (${isPassExpr}) AND elapsed <= (${thresholdExpr}) THEN 1 ELSE 0 END) AS apdex_satisfied,
            SUM(CASE WHEN (${isPassExpr}) AND elapsed > (${thresholdExpr}) AND elapsed <= (4 * (${thresholdExpr})) THEN 1 ELSE 0 END) AS apdex_tolerating,
            SUM(CASE WHEN NOT (${isPassExpr}) OR elapsed > (4 * (${thresholdExpr})) THEN 1 ELSE 0 END) AS apdex_frustrated
          FROM ${tbl}
          WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' ${exclSql}
          GROUP BY 1
          ORDER BY samples DESC
        `);

        const scenRows = await queryAll(conn, `
          SELECT
            ${appExpr} AS app_name,
            ${scenarioExpr} AS scenario_name,
            COUNT(*) AS samples,
            ROUND(AVG(elapsed), 1) AS avg_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.90), 1) AS p90_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.95), 1) AS p95_ms,
            ROUND(QUANTILE_CONT(elapsed, 0.99), 1) AS p99_ms,
            SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS errors
          FROM ${tbl}
          WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' ${exclSql}
          GROUP BY 1, 2
          ORDER BY samples DESC
        `);

        let httpErrors = [];
        if (cols.has('responseCode') && failedSamples > 0) {
          const msgExpr = cols.has('responseMessage')
            ? "COALESCE(NULLIF(TRIM(CAST(responseMessage AS VARCHAR)), ''), 'Error')"
            : "'Error'";
          const errRows = await queryAll(conn, `
            SELECT
              REGEXP_REPLACE(CAST(responseCode AS VARCHAR), '\\.0$', '') AS code,
              FIRST(${msgExpr}) AS message,
              COUNT(*) AS count
            FROM ${tbl}
            WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' AND NOT (${isPassExpr}) ${exclSql}
            GROUP BY 1
            ORDER BY count DESC
            LIMIT 15
          `);
          const errTotal = Math.max(errRows.reduce((acc, x) => acc + toNum(x.count), 0), 1);
          httpErrors = errRows.map((x) => ({
            code: String(x.code || 'ERR'),
            label: String(x.message || 'Error'),
            count: toNum(x.count),
            percentage: Number(((toNum(x.count) / errTotal) * 100).toFixed(1)),
          }));
        }

        let assertionFailures = [];
        if (cols.has('failureMessage') && failedSamples > 0) {
          const afRows = await queryAll(conn, `
            SELECT
              COALESCE(NULLIF(TRIM(CAST(failureMessage AS VARCHAR)), ''), 'Non-2xx HTTP Status / Request Failed') AS message,
              FIRST(CAST(label AS VARCHAR)) AS endpoint,
              COUNT(*) AS count
            FROM ${tbl}
            WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' AND NOT (${isPassExpr}) ${exclSql}
            GROUP BY 1
            ORDER BY count DESC
            LIMIT 10
          `);
          assertionFailures = afRows.map((x, idx) => ({
            id: `vault-assert-${idx + 1}`,
            assertion: String(x.message),
            endpoint: String(x.endpoint),
            count: toNum(x.count),
            severity: toNum(x.count) >= 20 ? 'critical' : 'warning',
          }));
        }

        // Detailed Error & URL Drilldown always stays at sub-sampler level — never filtered by
        // global label_inclusions or label_exclusions (only hardcoded bzm - Parallel Controller).
        let errorDetails = [];
        {
          const urlSql = cols.has('URL') ? 'CAST(URL AS VARCHAR)' : 'CAST(NULL AS VARCHAR)';
          const codeSql = cols.has('responseCode')
            ? "REGEXP_REPLACE(CAST(responseCode AS VARCHAR), '\\.0$', '')"
            : "'ERR'";
          const msgSql = cols.has('responseMessage')
            ? "COALESCE(NULLIF(TRIM(CAST(responseMessage AS VARCHAR)), ''), 'No error message recorded')"
            : "'No error message recorded'";
          const fmSql = cols.has('failureMessage')
            ? 'CAST(failureMessage AS VARCHAR)'
            : 'CAST(NULL AS VARCHAR)';
          const detRows = await queryAll(conn, `
            SELECT
              ${appExpr} AS app_name,
              ${scenarioExpr} AS scenario_name,
              CAST(label AS VARCHAR) AS endpoint,
              ${urlSql} AS url,
              ${codeSql} AS response_code,
              ${msgSql} AS response_message,
              ${fmSql} AS failure_message,
              COUNT(*) AS error_count
            FROM ${tbl}
            WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'
              AND NOT (${isPassExpr})
              AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%bzm - parallel controller%'
            GROUP BY 1, 2, 3, 4, 5, 6, 7
            ORDER BY error_count DESC
            LIMIT 60
          `);
          const nonContainer = detRows.filter(
            (d) => !/^Number of samples in transaction/i.test(String(d.response_message || ''))
          );
          const finalDet = nonContainer.length > 0 ? nonContainer : detRows;
          errorDetails = finalDet.map((d) => ({
            appName: String(d.app_name || ''),
            scenario: String(d.scenario_name || ''),
            endpoint: String(d.endpoint || ''),
            url: d.url && String(d.url).trim() && String(d.url).trim().toLowerCase() !== 'null' ? String(d.url).trim() : '',
            responseCode: String(d.response_code || 'Non-HTTP'),
            responseMessage: String(d.response_message || 'No error message recorded'),
            failureMessage: d.failure_message && String(d.failure_message).trim() && String(d.failure_message).trim().toLowerCase() !== 'null' ? String(d.failure_message).trim() : '',
            count: toNum(d.error_count, 0),
          }));
        }

        // Real telemetry-based workload phase detection
        const tsVus = tsRows.map((t) => toNum(t.active_vus, 1));
        const maxTsVu = Math.max(...tsVus, 1);
        const steadyThreshold = maxTsVu * 0.88;
        const firstSteadyIdx = tsVus.findIndex((v) => v >= steadyThreshold);
        let lastSteadyIdx = tsVus.length - 1;
        for (let i = tsVus.length - 1; i >= 0; i--) {
          if (tsVus[i] >= steadyThreshold) {
            lastSteadyIdx = i;
            break;
          }
        }

        const timeSeries = tsRows.map((t, idx) => {
          const iso = toIso(t.bucket_ts);
          const samples = toNum(t.samples, 1);
          const vus = toNum(t.active_vus, 1);
          let phase = 'steady';
          if (firstSteadyIdx > 0 && idx < firstSteadyIdx) {
            phase = 'ramp-up';
          } else if (lastSteadyIdx < tsRows.length - 1 && idx > lastSteadyIdx) {
            phase = 'ramp-down';
          }
          return {
            timestamp: formatHms(iso),
            isoTimestamp: iso,
            epochMs: Date.parse(iso),
            vus,
            throughput: Number((samples / bucketSecs).toFixed(2)),
            avg: toNum(t.avg_ms),
            p90: toNum(t.p90_ms),
            p95: toNum(t.p95_ms),
            p99: toNum(t.p99_ms),
            errorCount: toNum(t.errors, 0),
            errorRate: Number(((toNum(t.errors) / Math.max(samples, 1)) * 100).toFixed(2)),
            phase,
          };
        });

        const endpoints = epRows.map((e) => {
          const samples = toNum(e.samples, 1);
          const epName = String(e.endpoint);
          const slaThreshold = getRtThreshold(epName, sla);
          const tolBand = slaThreshold * (1 + sla.rtTolerancePct / 100);
          const actualRt = sla.rtMetric === 'p90' ? toNum(e.p90_ms) : toNum(e.p95_ms);
          const errPct = Number(((toNum(e.errors) / Math.max(samples, 1)) * 100).toFixed(2));
          return {
            endpoint: epName,
            appName: String(e.app_name),
            scenario: String(e.scenario_name),
            samples,
            avg: toNum(e.avg_ms),
            p90: toNum(e.p90_ms),
            p95: toNum(e.p95_ms),
            p99: toNum(e.p99_ms),
            max: toNum(e.max_ms),
            throughput: Number((samples / durSecs).toFixed(2)),
            errorPct: errPct,
            slaP95Ms: slaThreshold,
            rtBreached: sla.rtEnabled ? actualRt > tolBand : false,
            errorBreached: sla.errorEnabled ? errPct > sla.defaultErrorSla : false,
          };
        });

        const apps = appRows.map((a) => {
          const samples = toNum(a.samples, 1);
          const errors = toNum(a.errors, 0);
          const sat = toNum(a.apdex_satisfied, 0);
          const tol = toNum(a.apdex_tolerating, 0);
          const fru = toNum(a.apdex_frustrated, 0);
          const tot = Math.max(sat + tol + fru, 1);
          const score = Number(((sat + 0.5 * tol) / tot).toFixed(2));
          return {
            appName: String(a.app_name),
            samples,
            peakVUs: toNum(a.peak_vus, 1),
            throughput: Number((samples / durSecs).toFixed(2)),
            avg: toNum(a.avg_ms),
            p90: toNum(a.p90_ms),
            p95: toNum(a.p95_ms),
            p99: toNum(a.p99_ms),
            errors,
            errorPct: Number(((errors / Math.max(samples, 1)) * 100).toFixed(2)),
            apdexScore: score,
            apdexRating: getApdexRating(score),
          };
        });

        const scenarios = scenRows.map((s) => {
          const samples = toNum(s.samples, 1);
          const errors = toNum(s.errors, 0);
          const appName = String(s.app_name);
          const scenName = String(s.scenario_name);
          const scenEps = endpoints.filter((ep) => ep.appName === appName && ep.scenario === scenName);
          const totalLabels = scenEps.length;
          const passedLabels = scenEps.filter((ep) => !ep.rtBreached).length;
          return {
            appName,
            scenario: scenName,
            samples,
            throughput: Number((samples / durSecs).toFixed(2)),
            avg: toNum(s.avg_ms),
            p90: toNum(s.p90_ms),
            p95: toNum(s.p95_ms),
            p99: toNum(s.p99_ms),
            errors,
            errorPct: Number(((errors / Math.max(samples, 1)) * 100).toFixed(2)),
            passedLabels,
            totalLabels,
          };
        });

        const apSat = toNum(r.apdex_satisfied, 0);
        const apTol = toNum(r.apdex_tolerating, 0);
        const apFru = toNum(r.apdex_frustrated, 0);
        const apTot = Math.max(apSat + apTol + apFru, 1);
        const apScore = Number(((apSat + 0.5 * apTol) / apTot).toFixed(2));

        runs.push({
          id: `vault-${toolLabel.toLowerCase()}-${rid}`,
          name: `${r.project_name} - ${r.test_name} #${rid}`,
          source: 'duckdb-vault',
          tool: toolLabel,
          environment: `VAULT · ${toolLabel}`,
          startedAt: toIso(r.start_time),
          endedAt: toIso(r.end_time),
          durationMinutes: Math.max(Number((durSecs / 60).toFixed(1)), 0.1),
          sla: {
            p95Ms: sla.defaultP95Sla,
            errorRatePct: sla.defaultErrorSla,
            rtEnabled: sla.rtEnabled,
            rtMetric: sla.rtMetric,
            tolerancePct: sla.rtTolerancePct,
            errorEnabled: sla.errorEnabled,
            tpsEnabled: sla.tpsEnabled,
            tpsTarget: sla.tpsTarget,
            vuEnabled: sla.vuEnabled,
            vuTarget: sla.vuTarget,
            showOverallStatus: sla.showOverallStatus,
          },
          summary: {
            peakVUs,
            avgThroughputRps: Number((totalSamples / durSecs).toFixed(2)),
            p90ResponseTimeMs: toNum(r.p90_rt),
            p95ResponseTimeMs: toNum(r.p95_rt),
            errorRatePct: Number(((failedSamples / Math.max(totalSamples, 1)) * 100).toFixed(2)),
            totalRequests: totalSamples,
            failedRequests: failedSamples,
          },
          apdex: {
            score: apScore,
            rating: getApdexRating(apScore),
            satisfied: apSat,
            tolerating: apTol,
            frustrated: apFru,
            total: apSat + apTol + apFru,
            satisfiedPct: Number(((apSat / apTot) * 100).toFixed(1)),
            toleratingPct: Number(((apTol / apTot) * 100).toFixed(1)),
            frustratedPct: Number(((apFru / apTot) * 100).toFixed(1)),
          },
          apps,
          scenarios,
          timeSeries,
          endpoints,
          httpErrors,
          assertionFailures,
          errorDetails,
        });
      }
    }

    return {
      mode: 'live-duckdb',
      generatedAt: new Date().toISOString(),
      vaultPath: path.basename(dbPath),
      runs,
    };
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}

function loadFallbackJson() {
  const fallbackPath = path.join(PROJECT_ROOT, 'dashboard-ui', 'public', 'vault-runs.json');
  if (!fs.existsSync(fallbackPath)) {
    return { mode: 'empty', generatedAt: new Date().toISOString(), vaultPath: 'none', runs: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
  return { mode: 'cached-json', ...parsed };
}

const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());

// ============================================================
// AUTHENTICATION & ADMIN SESSION RBAC (Grafana-style Viewer + Admin)
// ============================================================

const SESSION_COOKIE = 'perf_delta_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSIONS = new Map();

function readSecrets() {
  const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
  return fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};
}

function writeSecrets(sec) {
  const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
  atomicWriteYaml(secPath, sec, '# Perf-Delta Secrets (git-ignored — do not commit)');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${key}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function parseCookies(req) {
  const raw = req.headers?.cookie || '';
  const map = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      map[k] = decodeURIComponent(v);
    }
  }
  return map;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const sess = SESSIONS.get(token);
  if (!sess) return null;
  if (Date.now() > sess.expiresAt) {
    SESSIONS.delete(token);
    return null;
  }
  sess.expiresAt = Date.now() + SESSION_TTL_MS;
  return { token, username: sess.username };
}

function createSession(res, username) {
  const token = crypto.randomBytes(32).toString('hex');
  SESSIONS.set(token, { username, expiresAt: Date.now() + SESSION_TTL_MS });
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return token;
}

function clearSession(req, res) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (token) SESSIONS.delete(token);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function requireAdmin(req, res, next) {
  const sess = getSession(req);
  if (!sess) {
    return res.status(401).json({ ok: false, error: 'Admin authentication required.' });
  }
  req.adminUser = sess.username;
  return next();
}

app.get('/api/auth/status', (req, res) => {
  const sec = readSecrets();
  const setupRequired = !Boolean(sec.admin_password_hash);
  const sess = getSession(req);
  return res.json({
    ok: true,
    authenticated: Boolean(sess),
    username: sess ? sess.username : null,
    setupRequired,
  });
});

app.post('/api/auth/setup', (req, res) => {
  try {
    const sec = readSecrets();
    if (sec.admin_password_hash) {
      return res.status(403).json({ ok: false, error: 'Admin account is already configured.' });
    }
    const username = String(req.body?.username || 'admin').trim() || 'admin';
    const password = String(req.body?.password || '');
    if (password.length < 6) {
      return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters.' });
    }
    sec.admin_username = username;
    sec.admin_password_hash = hashPassword(password);
    writeSecrets(sec);
    createSession(res, username);
    return res.json({ ok: true, authenticated: true, username, setupRequired: false });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Admin setup failed.' });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const sec = readSecrets();
    if (!sec.admin_password_hash) {
      return res.status(400).json({ ok: false, error: 'Admin account not configured yet. Please complete first-time setup.' });
    }
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const expectedUser = String(sec.admin_username || 'admin').trim();
    if (username.toLowerCase() !== expectedUser.toLowerCase() || !verifyPassword(password, sec.admin_password_hash)) {
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }
    createSession(res, expectedUser);
    return res.json({ ok: true, authenticated: true, username: expectedUser, setupRequired: false });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Login failed.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearSession(req, res);
  return res.json({ ok: true, authenticated: false });
});

app.post('/api/auth/change-password', requireAdmin, (req, res) => {
  try {
    const sec = readSecrets();
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const newUsername = String(req.body?.newUsername || sec.admin_username || 'admin').trim() || 'admin';

    if (!verifyPassword(currentPassword, sec.admin_password_hash)) {
      return res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ ok: false, error: 'New password must be at least 6 characters.' });
    }
    sec.admin_username = newUsername;
    sec.admin_password_hash = hashPassword(newPassword);
    writeSecrets(sec);
    createSession(res, newUsername);
    return res.json({ ok: true, username: newUsername, message: 'Admin credentials updated.' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Password update failed.' });
  }
});

app.get('/api/health', async (_req, res) => {
  const { dbPath, sla } = loadConfig();
  let hasAggTables = false;
  if (DuckDBInstance && fs.existsSync(dbPath)) {
    try {
      const inst = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
      const conn = await inst.connect();
      try {
        const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
        hasAggTables = AGG_TABLES.every((t) => tbls.includes(t));
      } finally {
        conn.closeSync();
        inst.closeSync();
      }
    } catch {
      hasAggTables = false;
    }
  }
  res.json({
    ok: true,
    duckdbDriverLoaded: Boolean(DuckDBInstance),
    vaultExists: fs.existsSync(dbPath),
    vaultFile: path.basename(dbPath),
    hasAggTables,
    slaMetric: sla.rtMetric,
    slaRtEnabled: sla.rtEnabled,
    slaOverridesCount: sla.rtOverrides.length,
    timestamp: new Date().toISOString(),
  });
});

const RUNS_CACHE = { key: '', payload: null };

function statKey(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return 'missing';
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'err';
  }
}

function computeRunsCacheKey() {
  const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
  const { dbPath } = loadConfig();
  const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
  const slaPath = resolveSlaPath(cfg);
  return `${dbPath}|${statKey(dbPath)}|${statKey(cfgPath)}|${statKey(slaPath)}`;
}

function invalidateRunsCache() {
  RUNS_CACHE.key = '';
  RUNS_CACHE.payload = null;
}

app.get('/api/runs', async (_req, res) => {
  try {
    const cacheKey = computeRunsCacheKey();
    if (RUNS_CACHE.payload && RUNS_CACHE.key === cacheKey) {
      return res.json({ ...RUNS_CACHE.payload, cached: true });
    }
    const livePayload = await fetchRunsFromDuckDB();
    if (livePayload) {
      RUNS_CACHE.key = cacheKey;
      RUNS_CACHE.payload = livePayload;
      return res.json({ ...livePayload, cached: false });
    }
    return res.json(loadFallbackJson());
  } catch (err) {
    console.error('[dashboard-api] DuckDB query failed, serving fallback:', err.message);
    return res.json(loadFallbackJson());
  }
});

const uploadTempDir = path.join(os.tmpdir(), 'perf-delta-uploads');
if (!fs.existsSync(uploadTempDir)) {
  fs.mkdirSync(uploadTempDir, { recursive: true });
}
const csvUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadTempDir),
    filename: (_req, file, cb) => {
      const safe = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safe}`);
    },
  }),
  fileFilter: (_req, file, cb) => {
    if (/\.csv$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Only .csv files are supported.'));
  },
  limits: { fileSize: 500 * 1024 * 1024, files: 30 },
});

app.post('/api/runs/inspect-path', requireAdmin, async (req, res) => {
  try {
    const rawTarget = String(req.body?.targetPath || req.body?.folderPath || '').trim().replace(/^"|"$/g, '');
    if (!rawTarget) {
      return res.status(400).json({ ok: false, error: 'Please enter a folder or .csv file path to preview.' });
    }
    if (!fs.existsSync(rawTarget)) {
      return res.status(400).json({ ok: false, error: `Path not found on server: ${rawTarget}` });
    }

    const stat = fs.statSync(rawTarget);
    let candidatePaths = [];
    if (stat.isFile()) {
      if (!/\.csv$/i.test(rawTarget)) {
        return res.status(400).json({ ok: false, error: `Selected file is not a .csv file: ${path.basename(rawTarget)}` });
      }
      candidatePaths = [rawTarget];
    } else if (stat.isDirectory()) {
      const csvNames = fs.readdirSync(rawTarget).filter((n) => /\.csv$/i.test(n)).sort();
      if (csvNames.length === 0) {
        return res.status(400).json({ ok: false, error: `No .csv files found in folder: ${rawTarget}` });
      }
      candidatePaths = csvNames.map((n) => path.join(rawTarget, n));
    } else {
      return res.status(400).json({ ok: false, error: `Unsupported path type: ${rawTarget}` });
    }

    const files = candidatePaths.map((fullPath) => {
      const name = path.basename(fullPath);
      const sizeBytes = fs.statSync(fullPath).size;
      try {
        const parsed = parseCsvFilename(name);
        return { name, sizeBytes, parsed, error: null };
      } catch (err) {
        return { name, sizeBytes, parsed: null, error: err?.message || 'Invalid CSV filename.' };
      }
    });

    const uniqueRunIds = [...new Set(files.filter((f) => f.parsed).map((f) => f.parsed.run_id))];
    const uniqueApps = [...new Set(files.filter((f) => f.parsed).map((f) => f.parsed.app_name))];
    let existingRunInVault = false;

    const { dbPath } = loadConfig();
    if (uniqueRunIds.length === 1 && DuckDBInstance && fs.existsSync(dbPath)) {
      let inst = null;
      let conn = null;
      try {
        inst = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
        conn = await inst.connect();
        const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
        const ridEsc = uniqueRunIds[0].replace(/'/g, "''");
        if (tbls.includes('agg_run_summary')) {
          const rows = await queryAll(conn, `SELECT COUNT(*) AS cnt FROM agg_run_summary WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'`);
          existingRunInVault = rows.length > 0 && toNum(rows[0].cnt, 0) > 0;
        } else if (tbls.includes('performance_history')) {
          const rows = await queryAll(conn, `SELECT COUNT(*) AS cnt FROM performance_history WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'`);
          existingRunInVault = rows.length > 0 && toNum(rows[0].cnt, 0) > 0;
        }
      } catch {
        existingRunInVault = false;
      } finally {
        if (conn) conn.closeSync();
        if (inst) inst.closeSync();
      }
    }

    return res.json({
      ok: true,
      resolvedPath: rawTarget,
      isFile: stat.isFile(),
      files,
      uniqueRunIds,
      uniqueApps,
      existingRunInVault,
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err?.message || 'Failed to inspect path.' });
  }
});

app.post('/api/runs/register', requireAdmin, (req, res) => {
  const isMultipart = /multipart\/form-data/i.test(String(req.headers['content-type'] || ''));
  const handleRegister = async (uploadedFiles) => {
    const tempPaths = (uploadedFiles || []).map((f) => f.path);
    try {
      const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
      const config = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
      const { dbPath } = loadConfig();
      const toolType = String(req.body?.toolType || 'jmeter').trim().toLowerCase() === 'neoload' ? 'neoload' : 'jmeter';
      const replaceExisting =
        req.body?.replaceExisting === true ||
        String(req.body?.replaceExisting || '').trim().toLowerCase() === 'true';
      const labelFilterParam = String(req.body?.labelFilterParam || '').trim();

      let filesToIngest = [];
      if (uploadedFiles && uploadedFiles.length > 0) {
        filesToIngest = uploadedFiles.map((f) => ({
          filePath: f.path,
          originalName: f.originalname,
        }));
      } else if (req.body?.folderPath) {
        const target = String(req.body.folderPath).trim().replace(/^"|"$/g, '');
        if (!fs.existsSync(target)) {
          return res.status(400).json({ ok: false, error: `Path not found: ${target}` });
        }
        const stat = fs.statSync(target);
        if (stat.isFile()) {
          if (!/\.csv$/i.test(target)) {
            return res.status(400).json({ ok: false, error: `File must be a .csv file: ${path.basename(target)}` });
          }
          filesToIngest = [{ filePath: target, originalName: path.basename(target) }];
        } else if (stat.isDirectory()) {
          const csvs = fs.readdirSync(target).filter((n) => /\.csv$/i.test(n)).sort();
          if (csvs.length === 0) {
            return res.status(400).json({ ok: false, error: `No .csv files found in: ${target}` });
          }
          filesToIngest = csvs.map((name) => ({
            filePath: path.join(target, name),
            originalName: name,
          }));
        } else {
          return res.status(400).json({ ok: false, error: `Invalid folder or CSV file path: ${target}` });
        }
      } else {
        return res.status(400).json({ ok: false, error: 'Upload at least one .csv file or specify a folder/file path.' });
      }

      const result = await registerCsvFiles({
        files: filesToIngest,
        toolType,
        dbPath,
        config,
        labelFilterParam,
        replaceExisting,
      });
      invalidateRunsCache();
      console.log(
        `[dashboard-api] Admin '${req.adminUser}' registered run #${result.runId} (${result.totalSamples} samples in ${result.elapsedMs}ms${replaceExisting ? ', replaced' : ''})`
      );
      return res.json(result);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err?.message || 'Registration failed.' });
    } finally {
      for (const p of tempPaths) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // ignore temp cleanup errors
        }
      }
    }
  };

  if (isMultipart) {
    csvUpload.array('files', 30)(req, res, (err) => {
      if (err) {
        return res.status(400).json({ ok: false, error: err.message || 'File upload failed.' });
      }
      handleRegister(req.files || []);
    });
  } else {
    handleRegister([]);
  }
});

app.delete('/api/runs/:runId', requireAdmin, async (req, res) => {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(503).json({ ok: false, error: 'DuckDB vault is unavailable.' });
  }
  const fullId = String(req.params.runId || '').trim();
  const rawRunId = fullId.replace(/^vault-[a-z]+-/i, '').trim();
  if (!rawRunId) {
    return res.status(400).json({ ok: false, error: 'Invalid runId.' });
  }

  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    const existingTables = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const ridEsc = rawRunId.replace(/'/g, "''");
    const fullEsc = fullId.replace(/'/g, "''");

    const targetTables = [
      'performance_history',
      'performance_history_jmeter',
      'performance_history_neoload',
      ...AGG_TABLES,
    ];
    const tablesCleared = [];
    for (const tbl of targetTables) {
      if (existingTables.includes(tbl)) {
        await conn.run(`DELETE FROM "${tbl}" WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'`);
        tablesCleared.push(tbl);
      }
    }
    if (existingTables.includes('ai_summaries')) {
      await conn.run(
        `DELETE FROM ai_summaries WHERE run_id = '${ridEsc}' OR run_id = '${fullEsc}' OR run_id LIKE '%-${ridEsc}' OR baseline_run_id = '${ridEsc}' OR baseline_run_id = '${fullEsc}' OR baseline_run_id LIKE '%-${ridEsc}'`
      );
      tablesCleared.push('ai_summaries');
    }
    await conn.run('CHECKPOINT;');
    invalidateRunsCache();
    console.log(`[dashboard-api] Admin '${req.adminUser}' deleted run '${rawRunId}' from ${tablesCleared.join(', ')}`);
    return res.json({ ok: true, deletedRunId: rawRunId, tablesCleared });
  } catch (err) {
    console.error('[dashboard-api] Delete run failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to delete run.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

function parseListParam(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(String).filter((s) => s && s !== 'ALL');
  const str = String(val).trim();
  if (!str || str === 'ALL') return [];
  if (str.startsWith('[')) {
    try {
      const arr = JSON.parse(str);
      if (Array.isArray(arr)) return arr.map(String).filter(Boolean);
    } catch {
      // fall through
    }
  }
  return str.split(',').map((s) => s.trim()).filter((s) => s && s !== 'ALL');
}

function buildSqlFilterClause(colExpr, values, mode) {
  if (!values || values.length === 0) return '';
  const op = mode === 'exclude' ? 'NOT IN' : 'IN';
  const quoted = values.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(', ');
  return ` AND ${colExpr} ${op} (${quoted})`;
}

app.get('/api/runs/:runId/timeseries', async (req, res) => {
  const { dbPath, excludedLabels, includedLabels } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ timeSeries: [] });
  }
  const rawRunId = String(req.params.runId || '').replace(/^vault-(jmeter|neoload)-/i, '');
  const appValues = parseListParam(req.query.apps ?? req.query.app);
  const appMode = req.query.appMode === 'exclude' ? 'exclude' : 'include';
  const scenValues = parseListParam(req.query.scenarios ?? req.query.scenario);
  const scenMode = req.query.scenarioMode === 'exclude' ? 'exclude' : 'include';
  const epValues = parseListParam(req.query.endpoints ?? req.query.endpoint);
  const epMode = req.query.endpointMode === 'exclude' ? 'exclude' : 'include';

  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const conn = await instance.connect();
  try {
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const tbl = tbls.includes('performance_history')
      ? 'performance_history'
      : tbls.find((t) => t.startsWith('performance_history_'));
    if (!tbl) return res.json({ timeSeries: [] });

    const ridEsc = rawRunId.replace(/'/g, "''");
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const scenExpr = "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')";
    const vuExpr = "GREATEST(COALESCE(MAX(TRY_CAST(allThreads AS INTEGER)), 0), COUNT(DISTINCT CONCAT(thread_group, '|', threadName)))";

    let where = `CAST(run_id AS VARCHAR) = '${ridEsc}'`;
    for (const s of HARDCODED_EXCLUDED_SUBSTRINGS) {
      where += ` AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%${s.replace(/'/g, "''")}%'`;
    }
    if (excludedLabels.length > 0) {
      where += ` AND label NOT IN (${excludedLabels.map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')})`;
    }
    where += buildInclusionSqlClause(includedLabels);
    where += buildSqlFilterClause('CAST(app_name AS VARCHAR)', appValues, appMode);
    where += buildSqlFilterClause(scenExpr, scenValues, scenMode);
    where += buildSqlFilterClause('CAST(label AS VARCHAR)', epValues, epMode);

    const durRows = await queryAll(conn, `
      SELECT GREATEST(date_diff('milliseconds', MIN(timestamp), MAX(timestamp)) / 1000.0, 1.0) AS dur_secs
      FROM ${tbl} WHERE ${where}
    `);
    const durSecs = durRows.length > 0 ? Math.max(toNum(durRows[0].dur_secs, 1), 1) : 1;
    const bucketSecs = durSecs <= 180 ? 5 : durSecs <= 600 ? 15 : durSecs <= 1800 ? 30 : 60;

    const tsRows = await queryAll(conn, `
      SELECT
        to_timestamp(FLOOR(epoch(timestamp) / ${bucketSecs}) * ${bucketSecs}) AS bucket_ts,
        ${vuExpr} AS active_vus,
        COUNT(*) AS samples,
        SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS errors,
        ROUND(AVG(elapsed), 1) AS avg_ms,
        ROUND(QUANTILE_CONT(elapsed, 0.90), 1) AS p90_ms,
        ROUND(QUANTILE_CONT(elapsed, 0.95), 1) AS p95_ms,
        ROUND(QUANTILE_CONT(elapsed, 0.99), 1) AS p99_ms
      FROM ${tbl}
      WHERE ${where}
      GROUP BY 1
      ORDER BY 1 ASC
    `);

    const timeSeries = tsRows.map((t) => {
      const iso = toIso(t.bucket_ts);
      const samples = toNum(t.samples, 1);
      return {
        timestamp: formatHms(iso),
        isoTimestamp: iso,
        epochMs: Date.parse(iso),
        vus: toNum(t.active_vus, 1),
        throughput: Number((samples / bucketSecs).toFixed(2)),
        avg: toNum(t.avg_ms),
        p90: toNum(t.p90_ms),
        p95: toNum(t.p95_ms),
        p99: toNum(t.p99_ms),
        errorCount: toNum(t.errors, 0),
        errorRate: Number(((toNum(t.errors) / Math.max(samples, 1)) * 100).toFixed(2)),
        phase: 'steady',
      };
    });

    return res.json({ timeSeries });
  } catch (err) {
    console.error('[dashboard-api] Filtered timeseries failed:', err.message);
    return res.json({ timeSeries: [] });
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
});

// ============================================================
// ADMIN DIAGNOSTIC HISTOGRAM (By Application, Configurable Bin ms + Multi-Baseline)
// ============================================================
app.get('/api/runs/:runId/histogram', requireAdmin, async (req, res) => {
  const { dbPath, excludedLabels, includedLabels, sla } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }

  const fullCurrentId = String(req.params.runId || '');
  const rawRunId = fullCurrentId.replace(/^vault-(jmeter|neoload)-/i, '');
  const parsedBin = Math.round(Number(req.query.binMs));
  const binMs = Number.isFinite(parsedBin) ? Math.min(10000, Math.max(10, parsedBin)) : 250;
  const rawCap = String(req.query.capMode || 'auto').toLowerCase();
  const capMode = rawCap === 'sla2x' || rawCap === 'none' ? rawCap : 'auto';

  const rawBaselineIds = parseListParam(req.query.baselineIds ?? req.query.baselines);
  const seenBaseRaw = new Set([rawRunId]);
  const baselineEntries = [];
  for (const fullId of rawBaselineIds) {
    const cleanRaw = String(fullId).replace(/^vault-(jmeter|neoload)-/i, '');
    if (!cleanRaw || seenBaseRaw.has(cleanRaw)) continue;
    seenBaseRaw.add(cleanRaw);
    baselineEntries.push({
      runId: String(fullId),
      rawId: cleanRaw,
      label: `#${cleanRaw}`,
    });
    if (baselineEntries.length >= 4) break;
  }

  const appValues = parseListParam(req.query.apps ?? req.query.app);
  const appMode = req.query.appMode === 'exclude' ? 'exclude' : 'include';
  const scenValues = parseListParam(req.query.scenarios ?? req.query.scenario);
  const scenMode = req.query.scenarioMode === 'exclude' ? 'exclude' : 'include';
  const epValues = parseListParam(req.query.endpoints ?? req.query.endpoint);
  const epMode = req.query.endpointMode === 'exclude' ? 'exclude' : 'include';

  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const conn = await instance.connect();
  try {
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const tbl = tbls.includes('performance_history')
      ? 'performance_history'
      : tbls.find((t) => t.startsWith('performance_history_'));
    if (!tbl) {
      return res.json({
        ok: true,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        binMs,
        capMode,
        apps: [],
      });
    }

    const allRawIds = [rawRunId, ...baselineEntries.map((b) => b.rawId)];
    const runIdListSql = allRawIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const appExpr = "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'Default App')";
    const scenExpr = "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')";

    let where = `CAST(run_id AS VARCHAR) IN (${runIdListSql}) AND elapsed IS NOT NULL`;
    for (const s of HARDCODED_EXCLUDED_SUBSTRINGS) {
      where += ` AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%${s.replace(/'/g, "''")}%'`;
    }
    if (excludedLabels.length > 0) {
      where += ` AND label NOT IN (${excludedLabels.map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')})`;
    }
    where += buildInclusionSqlClause(includedLabels);
    where += buildSqlFilterClause(appExpr, appValues, appMode);
    where += buildSqlFilterClause(scenExpr, scenValues, scenMode);
    where += buildSqlFilterClause('CAST(label AS VARCHAR)', epValues, epMode);

    const [statRows, binRows] = await Promise.all([
      queryAll(
        conn,
        `
        SELECT
          CAST(run_id AS VARCHAR) AS run_id,
          ${appExpr} AS app_name,
          COUNT(*) AS total_samples,
          ROUND(MIN(GREATEST(elapsed, 0)), 1) AS min_ms,
          ROUND(AVG(GREATEST(elapsed, 0)), 1) AS avg_ms,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.50), 1) AS p50_ms,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.90), 1) AS p90_ms,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.95), 1) AS p95_ms,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.99), 1) AS p99_ms,
          ROUND(MAX(GREATEST(elapsed, 0)), 1) AS max_ms
        FROM ${tbl}
        WHERE ${where}
        GROUP BY 1, 2
        ORDER BY total_samples DESC
      `
      ),
      queryAll(
        conn,
        `
        SELECT
          CAST(run_id AS VARCHAR) AS run_id,
          ${appExpr} AS app_name,
          CAST(FLOOR(GREATEST(elapsed, 0) / ${binMs}) * ${binMs} AS BIGINT) AS bin_start,
          COUNT(*) AS tx_count,
          SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS error_count
        FROM ${tbl}
        WHERE ${where}
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3 ASC
      `
      ),
    ]);

    const statMap = new Map(); // key: `${runId}|${appName}`
    const orderedAppNames = [];
    const seenAppNames = new Set();
    for (const row of statRows) {
      const rId = String(row.run_id);
      const appName = String(row.app_name || 'Default App');
      statMap.set(`${rId}|${appName}`, row);
      if (rId === rawRunId && !seenAppNames.has(appName)) {
        seenAppNames.add(appName);
        orderedAppNames.push(appName);
      }
    }
    for (const row of statRows) {
      const appName = String(row.app_name || 'Default App');
      if (!seenAppNames.has(appName)) {
        seenAppNames.add(appName);
        orderedAppNames.push(appName);
      }
    }

    const binsByKey = new Map(); // key: `${runId}|${appName}`
    for (const row of binRows) {
      const key = `${String(row.run_id)}|${String(row.app_name || 'Default App')}`;
      if (!binsByKey.has(key)) binsByKey.set(key, []);
      binsByKey.get(key).push({
        binStart: toNum(row.bin_start, 0),
        count: toNum(row.tx_count, 0),
        errorCount: toNum(row.error_count, 0),
      });
    }

    const buildAlignedBins = (rawBins, totalSamples, effectiveMaxMs, includeOverflow) => {
      const safeTotal = Math.max(totalSamples, 1);
      const bucketMap = new Map();
      let overflowCount = 0;
      let overflowErr = 0;

      for (const b of rawBins) {
        if (b.binStart >= effectiveMaxMs) {
          overflowCount += b.count;
          overflowErr += b.errorCount;
        } else {
          const prev = bucketMap.get(b.binStart) || { count: 0, errorCount: 0 };
          prev.count += b.count;
          prev.errorCount += b.errorCount;
          bucketMap.set(b.binStart, prev);
        }
      }

      const bins = [];
      let cumulative = 0;
      for (let start = 0; start < effectiveMaxMs; start += binMs) {
        const hit = bucketMap.get(start) || { count: 0, errorCount: 0 };
        cumulative += hit.count;
        const end = start + binMs;
        bins.push({
          binStart: start,
          binEnd: end,
          label: `${start.toLocaleString()}–${end.toLocaleString()}`,
          count: hit.count,
          errorCount: hit.errorCount,
          pct: Number(((hit.count / safeTotal) * 100).toFixed(2)),
          cumulativePct: Number(((cumulative / safeTotal) * 100).toFixed(2)),
          isOverflow: false,
        });
      }

      if (includeOverflow) {
        cumulative += overflowCount;
        bins.push({
          binStart: effectiveMaxMs,
          binEnd: null,
          label: `≥ ${effectiveMaxMs.toLocaleString()}`,
          count: overflowCount,
          errorCount: overflowErr,
          pct: Number(((overflowCount / safeTotal) * 100).toFixed(2)),
          cumulativePct: Number(((cumulative / safeTotal) * 100).toFixed(2)),
          isOverflow: true,
        });
      }
      return bins;
    };

    const apps = orderedAppNames.map((appName) => {
      const s = statMap.get(`${rawRunId}|${appName}`) || null;
      const baseStatPairs = baselineEntries
        .map((be) => ({ entry: be, stat: statMap.get(`${be.rawId}|${appName}`) || null }))
        .filter((p) => p.stat !== null);

      const allStatsForApp = [...(s ? [s] : []), ...baseStatPairs.map((p) => p.stat)];
      const maxP99Across = Math.max(...allStatsForApp.map((st) => toNum(st.p99_ms, 0)), 0);
      const maxValAcross = Math.max(...allStatsForApp.map((st) => toNum(st.max_ms, 0)), 0);

      let effectiveMaxMs;
      if (capMode === 'sla2x') {
        const target = Math.max(sla.defaultP95Sla * 2, binMs * 4);
        effectiveMaxMs = Math.min(binMs * 80, Math.ceil(target / binMs) * binMs);
      } else if (capMode === 'none') {
        effectiveMaxMs = Math.min(
          binMs * 120,
          Math.max(binMs, Math.ceil((maxValAcross + 1) / binMs) * binMs)
        );
      } else {
        const target = Math.max(maxP99Across, sla.defaultP95Sla * 1.25, binMs * 4);
        effectiveMaxMs = Math.min(binMs * 60, Math.ceil(target / binMs) * binMs);
      }

      const curRawBins = binsByKey.get(`${rawRunId}|${appName}`) || [];
      const anyOverflow =
        curRawBins.some((b) => b.binStart >= effectiveMaxMs) ||
        baseStatPairs.some(({ entry }) =>
          (binsByKey.get(`${entry.rawId}|${appName}`) || []).some((b) => b.binStart >= effectiveMaxMs)
        );

      const totalSamples = s ? toNum(s.total_samples, 0) : 0;
      const bins = buildAlignedBins(curRawBins, totalSamples, effectiveMaxMs, anyOverflow);

      const baselines = baseStatPairs.map(({ entry, stat }) => {
        const bSamples = toNum(stat.total_samples, 0);
        const bRawBins = binsByKey.get(`${entry.rawId}|${appName}`) || [];
        return {
          runId: entry.runId,
          label: entry.label,
          totalSamples: bSamples,
          minMs: toNum(stat.min_ms, 0),
          avgMs: toNum(stat.avg_ms, 0),
          p50Ms: toNum(stat.p50_ms, 0),
          p90Ms: toNum(stat.p90_ms, 0),
          p95Ms: toNum(stat.p95_ms, 0),
          p99Ms: toNum(stat.p99_ms, 0),
          maxMs: toNum(stat.max_ms, 0),
          bins: buildAlignedBins(bRawBins, bSamples, effectiveMaxMs, anyOverflow),
        };
      });

      return {
        appName,
        totalSamples,
        minMs: s ? toNum(s.min_ms, 0) : 0,
        avgMs: s ? toNum(s.avg_ms, 0) : 0,
        p50Ms: s ? toNum(s.p50_ms, 0) : 0,
        p90Ms: s ? toNum(s.p90_ms, 0) : 0,
        p95Ms: s ? toNum(s.p95_ms, 0) : 0,
        p99Ms: s ? toNum(s.p99_ms, 0) : 0,
        maxMs: s ? toNum(s.max_ms, 0) : 0,
        effectiveMaxMs,
        hasOverflow: anyOverflow,
        bins,
        baselines,
      };
    });

    return res.json({
      ok: true,
      runId: fullCurrentId,
      baselineRunIds: baselineEntries.map((b) => b.runId),
      binMs,
      capMode,
      apps,
    });
  } catch (err) {
    console.error('[dashboard-api] Histogram query failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Histogram query failed.' });
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
});

// ============================================================
// PERSISTED AI SUMMARIES (DuckDB ai_summaries table)
// ============================================================

async function readSavedAiSummary(scopeKey) {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath) || !scopeKey) return null;
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    if (!tbls.includes('ai_summaries')) return null;
    const esc = String(scopeKey).replace(/'/g, "''");
    const rows = await queryAll(
      conn,
      `SELECT provider, model, paragraphs_json, next_steps_json, updated_by, updated_at
       FROM ai_summaries WHERE scope_key = '${esc}' LIMIT 1`
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      provider: String(r.provider || 'AI'),
      model: String(r.model || ''),
      paragraphs: JSON.parse(String(r.paragraphs_json || '[]')),
      nextSteps: JSON.parse(String(r.next_steps_json || '[]')),
      updatedBy: String(r.updated_by || 'admin'),
      updatedAt: toIso(r.updated_at),
    };
  } catch {
    return null;
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
}

async function saveAiSummaryToDb(payload) {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath) || !payload.scopeKey) return;
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await conn.run(`
      CREATE TABLE IF NOT EXISTS ai_summaries (
        scope_key VARCHAR PRIMARY KEY,
        run_id VARCHAR,
        baseline_run_id VARCHAR,
        provider VARCHAR,
        model VARCHAR,
        paragraphs_json VARCHAR,
        next_steps_json VARCHAR,
        updated_by VARCHAR,
        updated_at TIMESTAMP
      )
    `);
    const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
    await conn.run(`DELETE FROM ai_summaries WHERE scope_key = ${q(payload.scopeKey)}`);
    await conn.run(`
      INSERT INTO ai_summaries (
        scope_key, run_id, baseline_run_id, provider, model,
        paragraphs_json, next_steps_json, updated_by, updated_at
      ) VALUES (
        ${q(payload.scopeKey)},
        ${q(payload.runId)},
        ${q(payload.baselineRunId)},
        ${q(payload.provider)},
        ${q(payload.model)},
        ${q(JSON.stringify(payload.paragraphs || []))},
        ${q(JSON.stringify(payload.nextSteps || []))},
        ${q(payload.updatedBy)},
        CURRENT_TIMESTAMP
      )
    `);
  } catch (err) {
    console.warn('[dashboard-api] Could not persist AI summary to DuckDB:', err.message);
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
}

app.get('/api/ai-summary', async (req, res) => {
  try {
    const scopeKey = String(req.query.scopeKey || '').trim();
    if (!scopeKey) return res.json({ ok: true, found: false });
    const saved = await readSavedAiSummary(scopeKey);
    if (!saved) return res.json({ ok: true, found: false });
    return res.json({ ok: true, found: true, summary: saved });
  } catch (err) {
    return res.json({ ok: false, found: false, reason: err?.message });
  }
});

app.delete('/api/ai-summary', requireAdmin, async (req, res) => {
  const scopeKey = String(req.query.scopeKey || '').trim();
  const { dbPath } = loadConfig();
  if (!scopeKey || !DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ ok: true });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    if (tbls.includes('ai_summaries')) {
      await conn.run(`DELETE FROM ai_summaries WHERE scope_key = '${scopeKey.replace(/'/g, "''")}'`);
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.put('/api/ai-summary', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const scopeKey = String(body.scopeKey || '').trim();
    if (!scopeKey) {
      return res.status(400).json({ ok: false, error: 'scopeKey is required.' });
    }
    const paragraphs = Array.isArray(body.paragraphs)
      ? body.paragraphs.map((p) => String(p ?? '').replace(/\r/g, '')).filter((p) => p.trim().length > 0)
      : [];
    if (paragraphs.length === 0) {
      return res.status(400).json({ ok: false, error: 'Executive Summary cannot be empty.' });
    }
    const nextSteps = Array.isArray(body.nextSteps)
      ? body.nextSteps
          .map((s) => String(s ?? '').trim().replace(/^([-*•]|\d+[.)])\s+/, '').trim())
          .filter(Boolean)
      : [];

    const rawProvider = String(body.provider || '').trim();
    const providerName = !rawProvider || /^manual$/i.test(rawProvider)
      ? 'Manual'
      : /\(Edited\)$/i.test(rawProvider)
      ? rawProvider
      : `${rawProvider} (Edited)`;
    const modelName = String(body.model || (providerName === 'Manual' ? 'manual-edit' : '')).trim();
    const updatedAt = new Date().toISOString();

    await saveAiSummaryToDb({
      scopeKey,
      runId: String(body.runId || ''),
      baselineRunId: String(body.baselineRunId || ''),
      provider: providerName,
      model: modelName,
      paragraphs,
      nextSteps,
      updatedBy: req.adminUser || 'admin',
    });

    return res.json({
      ok: true,
      provider: providerName,
      model: modelName,
      paragraphs,
      nextSteps,
      updatedBy: req.adminUser || 'admin',
      updatedAt,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to save summary.' });
  }
});

app.post('/api/ai-summary', requireAdmin, async (req, res) => {
  try {
    const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
    const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
    const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
    const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};

    const aiConfig = resolveActiveAiConfig(cfg);
    const useGemini = aiConfig.provider === 'gemini';
    const effectiveUrl = aiConfig.url;
    const aiModel = aiConfig.modelId;

    const apiKey = useGemini
      ? String(sec.gemini_api_key || process.env.GEMINI_API_KEY || '').trim()
      : String(sec.amplify_token || '').trim();

    if (!apiKey) {
      return res.json({
        ok: false,
        reason: useGemini
          ? 'Active AI provider is Google Gemini, but no Gemini API key is configured. Add it in Settings → AI Executive Summary (or set GEMINI_API_KEY).'
          : 'Active AI provider is Planit Amplify, but no Amplify API token is configured. Add it in Settings → AI Executive Summary.',
      });
    }

    const fmtPromptMs = (val) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return String(val ?? 0);
      return Math.abs(n) >= 100 ? Math.round(n).toLocaleString('en-US') : String(Number(n.toFixed(1)));
    };

    const body = req.body || {};
    const vars = {
      app_names: String(body.appNames || body.runName || 'Application'),
      env: String(body.env || 'Test'),
      test_type: String(body.testType || 'Performance Test'),
      run_date: String(body.runDate || new Date().toISOString().slice(0, 10)),
      vu_actual: Number.isFinite(Number(body.peakVUs)) ? Number(body.peakVUs).toLocaleString('en-US') : String(body.peakVUs ?? 0),
      duration_minutes: String(body.durationMinutes ?? 0),
      duration_desc: String(body.durationDesc || `${body.durationMinutes || 0} minutes`),
      total_requests: Number.isFinite(Number(body.totalRequests))
        ? Number(body.totalRequests).toLocaleString('en-US')
        : String(body.totalRequests ?? 0),
      ramp_up: String(body.rampUp || ''),
      steady_state: String(body.steadyState || ''),
      ramp_down: String(body.rampDown || ''),
      throughput: Number.isFinite(Number(body.avgThroughputRps))
        ? Number(body.avgThroughputRps).toFixed(2)
        : String(body.avgThroughputRps ?? 0),
      error_rate: Number.isFinite(Number(body.errorRatePct))
        ? Number(body.errorRatePct).toFixed(2)
        : String(body.errorRatePct ?? 0),
      latency: fmtPromptMs(body.p95ResponseTimeMs ?? 0),
      current_rt: fmtPromptMs(body.p95ResponseTimeMs ?? 0),
      rt_metric: String(body.rtMetric || 'P95'),
      apdex_score: Number.isFinite(Number(body.apdexScore)) ? Number(body.apdexScore).toFixed(2) : 'N/A',
      apdex_rating: String(body.apdexRating || 'N/A'),
      baseline_run_id: String(body.baselineRunId || 'N/A'),
      baseline_comp: String(
        body.baselineComp ||
          (body.baselineName
            ? `vs ${body.baselineName} (${fmtPromptMs(body.baselineP95Ms)} ms)`
            : 'standalone single-run, no baseline')
      ),
      overall_status: String(body.overallStatus || 'INFO'),
      breach_cnt: String(body.breachCount ?? 0),
      worst_label: String(body.slowestEndpoint?.name || 'N/A'),
      worst_rt: fmtPromptMs(body.slowestEndpoint?.p95 ?? 0),
      worst_sla: fmtPromptMs(body.slowestEndpoint?.sla ?? 3000),
      flow_theme: String(body.flowTheme || body.scopeLabel || 'Full Run'),
      journey_breakdown: String(body.journeyBreakdown || body.scenarioSummary || 'No scenario breakdown available.'),
      sla_breaches_breakdown: String(body.slaBreachesBreakdown || '0 SLA breaches.'),
      transaction_highlights: String(body.transactionHighlights || 'No transaction highlights available.'),
      error_breakdown: String(body.errorBreakdown || body.errorSummary || '0 errors recorded.'),
    };

    const rawTemplate = String(cfg.ai_prompt_template || '').trim();
    let prompt = '';
    if (rawTemplate) {
      prompt = rawTemplate.replace(/\{([a-z0-9_]+)\}/gi, (match, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match
      );
      if (body.scopeLabel && body.scopeLabel !== 'ALL' && body.scopeLabel !== 'Full Run') {
        prompt += `\n\nActive Filter Scope: ${body.scopeLabel}`;
      }
      if (!body.baselineName) {
        prompt += '\n\nNote: This is a standalone single-run report with no baseline; omit baseline comparisons and summarise current performance directly.';
      }
    } else {
      prompt = [
        'Write a clear, natural executive summary of this performance test for project stakeholders.',
        'Use plain natural British English. Bold key metrics, scenario names, and transaction names with **...**.',
        'Do NOT include any preamble.',
        'Output Paragraph 1 (2-3 sentences), followed by concise bullets starting with "- ", then "Next steps:" and 3 bullet points starting with "- ".',
        '',
        `Application: ${vars.app_names} (${vars.env}) | Test Type: ${vars.test_type} | Run Date: ${vars.run_date}`,
        `Workload: ${vars.vu_actual} VUs (${vars.duration_desc}) | Throughput: ${vars.throughput} TPS | Error Rate: ${vars.error_rate}% | ${vars.rt_metric}: ${vars.latency} ms (${vars.baseline_comp})`,
        `Status: ${vars.overall_status} | Breaches: ${vars.breach_cnt} | Slowest: ${vars.worst_label} at ${vars.worst_rt} ms vs ${vars.worst_sla} ms`,
        `User Journey Breakdown:\n${vars.journey_breakdown}`,
        `Error Breakdown:\n${vars.error_breakdown}`,
      ].join('\n');
    }

    const customNotes = String(body.customNotes || '').trim();
    if (customNotes) {
      const existingParas = Array.isArray(body.existingParagraphs)
        ? body.existingParagraphs.map((p) => String(p || '').trim()).filter(Boolean)
        : [];
      const existingSteps = Array.isArray(body.existingNextSteps)
        ? body.existingNextSteps.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      if (existingParas.length > 0) {
        prompt += [
          '',
          '',
          'CURRENT SUMMARY TO REFINE (preserve verified metrics and keep the exact required layout):',
          existingParas.join('\n'),
          existingSteps.length > 0 ? `\nCurrent Next steps:\n${existingSteps.map((s) => `- ${s}`).join('\n')}` : '',
          '',
          'ADDITIONAL ENGINEER NOTES / REFINEMENT INSTRUCTIONS (MUST incorporate cleanly into the Executive Summary and/or Next steps):',
          customNotes,
        ].join('\n');
      } else {
        prompt += `\n\nADDITIONAL ENGINEER NOTES TO INCORPORATE:\n${customNotes}`;
      }
    }

    let rawText = '';
    if (useGemini) {
      const endpoint = effectiveUrl.includes(':generateContent')
        ? effectiveUrl.replace('{model}', aiModel)
        : `${effectiveUrl.replace(/\/+$/, '')}/${aiModel}:generateContent`;
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(35000),
      });
      if (!resp.ok) {
        return res.json({ ok: false, reason: `Gemini API returned HTTP ${resp.status}.` });
      }
      const data = await resp.json();
      rawText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    } else {
      const resp = await fetch(effectiveUrl, {
        method: 'POST',
        headers: {
          accept: '*/*',
          token: apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model_id: aiModel,
          messages: [{ role: 'user', content: prompt }],
          parameters: { temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(35000),
      });
      if (!resp.ok) {
        return res.json({ ok: false, reason: `Amplify API returned HTTP ${resp.status}.` });
      }
      const data = await resp.json();
      rawText = String(data?.assistant_resp || '').trim();
    }

    if (!rawText || rawText.length < 30) {
      return res.json({ ok: false, reason: 'AI provider returned an empty response.' });
    }

    // Strip reasoning/thinking blocks emitted by Amplify reasoning models (both "---"-separated
    // sections and plain blank-line-separated chain-of-thought blocks with no "---" dividers).
    rawText = rawText
      .replace(/<(?:think|thinking|reasoning)>[\s\S]*?<\/(?:think|thinking|reasoning)>/gi, '')
      .trim();
    const reasoningRe =
      /\b(I'm|I’m|I will|I'll|I’ll|I've|I’ve|I need to|I should|I see that|I can|I'd|I’d|Let me|Now,\s*let's|Now,\s*let’s|let's get that final|let’s get that final|Planning for|Drafting|Deciding on|Formatting|Creating a|Thinking)\b/i;
    const hrSections = rawText.split(/\r?\n\s*---+\s*\r?\n/);
    if (hrSections.length > 1) {
      while (hrSections.length > 1 && reasoningRe.test(hrSections[0])) {
        hrSections.shift();
      }
      rawText = hrSections.join('\n\n').trim();
    }
    const paraBlocks = rawText.split(/\r?\n\s*\r?\n/);
    if (paraBlocks.length > 1) {
      let lastReasoningIdx = -1;
      for (let i = 0; i < paraBlocks.length - 1; i++) {
        if (reasoningRe.test(paraBlocks[i])) {
          lastReasoningIdx = i;
        }
      }
      if (lastReasoningIdx >= 0) {
        rawText = paraBlocks.slice(lastReasoningIdx + 1).join('\n\n').trim();
      }
    }

    const parts = rawText.split(/\r?\n\s*(?:[-*•]\s*)?[*_#]*\s*(?:Next steps|Recommended actions|Key actions)[*_:\s]*\r?\n/i);
    const narrativePart = (parts[0] || rawText).trim();
    const stepsPart = (parts[1] || '').trim();

    // Parse narrative preserving Paragraph 1 and individual "- " findings bullets (Improved / Broadly Stable / Regressions / Error Summary)
    const rawLines = narrativePart.split(/\r?\n/);
    const paragraphs = [];
    let currentPara = [];
    const flushPara = () => {
      if (currentPara.length === 0) return;
      const joined = currentPara
        .join(' ')
        .replace(/^[*_#]*\s*PARAGRAPH\s*\d+\s*[:\-–—]?\s*[*_#]*\s*/i, '')
        .trim();
      currentPara = [];
      if (joined && !/^(here('s| is)|below is|executive summary\b)/i.test(joined)) {
        paragraphs.push(joined);
      }
    };

    let lastWasHeadingBullet = false;
    for (const rawLine of rawLines) {
      const indentMatch = rawLine.match(/^(\s*)/);
      const indentLen = indentMatch ? indentMatch[1].replace(/\t/g, '  ').length : 0;
      const line = rawLine.trim();
      if (!line) {
        flushPara();
        continue;
      }
      if (/^([-*•])\s+/.test(line)) {
        flushPara();
        const bulletText = line.replace(/^([-*•])\s+/, '').trim();
        if (bulletText) {
          const isBoldHeading = /^\*\*[^*]+:\*\*\s*$/.test(bulletText) || /^[^:]{2,40}:\s*$/.test(bulletText);
          const isSub = indentLen >= 2 || (lastWasHeadingBullet && !/^\*\*[^*]+:\*\*/.test(bulletText));
          paragraphs.push(isSub ? `  - ${bulletText}` : `- ${bulletText}`);
          if (!isSub) {
            lastWasHeadingBullet = isBoldHeading;
          }
        }
      } else {
        lastWasHeadingBullet = false;
        currentPara.push(line);
      }
    }
    flushPara();

    const rawNextSteps = stepsPart
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^([-*•]|\d+[.)])\s+/.test(l))
      .map((l) => l.replace(/^([-*•]|\d+[.)])\s+/, '').trim())
      .slice(0, 4);

    // Post-sanitize AI output: strip "(None present in the data)" placeholders, drop orphan empty
    // category headings, and convert accidental gerund fragments in Next Steps to imperatives.
    const isNonePlaceholder = (s) =>
      /^(?:\s*[-*•]\s*)?[*_(\[]*(?:none(?:\s+(?:present|recorded|observed|detected|found)[^)\]*]*)?|n\/a|no\s+(?:improved|stable|broadly\s+stable|regressed|regressions|unmatched)(?:\s+user)?\s+(?:journeys?|transactions?|items?)[^)\]*]*)[*_)\].:\s]*$/i.test(
        String(s || '').trim()
      );
    const isPureCategoryHeading = (s) =>
      /^-\s+(?:\*\*[^*]+:\*\*|\*\*[^*]+\*\*:|[^:]{2,50}:)\s*$/.test(String(s || '').trim());

    const nonEmptyParas = paragraphs.filter((p) => !isNonePlaceholder(p));
    const cleanedParas = nonEmptyParas.filter((p, idx) => {
      if (!isPureCategoryHeading(p)) return true;
      const next = nonEmptyParas[idx + 1] || '';
      return /^\s{2,}[-*•]\s+/.test(next);
    });

    const nextSteps = rawNextSteps.map((step) =>
      step
        .replace(/^Re-running\b/i, 'Re-run')
        .replace(/^Investigating\b/i, 'Investigate')
        .replace(/^Optimising\b/i, 'Optimise')
        .replace(/^Resolving\b/i, 'Resolve')
        .replace(/^Reviewing\b/i, 'Review')
    );

    const finalParagraphs = cleanedParas.length > 0 ? cleanedParas : [narrativePart];
    const providerName = useGemini ? 'Gemini' : 'Amplify';
    const updatedAt = new Date().toISOString();

    if (body.scopeKey) {
      await saveAiSummaryToDb({
        scopeKey: String(body.scopeKey),
        runId: String(body.runId || ''),
        baselineRunId: String(body.baselineRunId || ''),
        provider: providerName,
        model: aiModel,
        paragraphs: finalParagraphs,
        nextSteps,
        updatedBy: req.adminUser || 'admin',
      });
    }

    return res.json({
      ok: true,
      provider: providerName,
      model: aiModel,
      paragraphs: finalParagraphs,
      nextSteps,
      updatedBy: req.adminUser || 'admin',
      updatedAt,
    });
  } catch (err) {
    return res.json({ ok: false, reason: err?.message || 'AI request failed.' });
  }
});

// ============================================================
// LIVE SETTINGS API (config.yaml + SLA/performance-sla.yaml + secrets.yaml)
// ============================================================

function maskSecret(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function atomicWriteYaml(filePath, data, headerComment = '') {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const dumped = yaml.dump(data, { lineWidth: 120, noRefs: true, quotingType: '"' });
  const content = headerComment ? `${headerComment.trimEnd()}\n\n${dumped}` : dumped;
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function resolveSlaPath(cfg) {
  const rawSla = cfg?.sla_file_path && String(cfg.sla_file_path).trim()
    ? String(cfg.sla_file_path).trim()
    : 'SLA/performance-sla.yaml';
  return path.isAbsolute(rawSla) ? rawSla : path.resolve(PROJECT_ROOT, rawSla);
}

const DEFAULT_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_AMPLIFY_URL = 'https://amplify.planittesting.com/external/api/completion';
const DEFAULT_AMPLIFY_MODEL = '19b89d52-23cf-463d-a5bb-c2896a0f8661';

function resolveAiProviders(cfg) {
  const legacyUrl = String(cfg?.ai_url || '').trim();
  const legacyModel = String(cfg?.ai_model_id || '').trim();
  const legacyIsGemini = /generativelanguage\.googleapis\.com/i.test(legacyUrl);

  const explicit = String(cfg?.ai_provider || '').trim().toLowerCase();
  const provider =
    explicit === 'gemini' || explicit === 'amplify'
      ? explicit
      : legacyIsGemini
      ? 'gemini'
      : 'amplify';

  const gCfg = cfg?.ai_providers?.gemini || {};
  const aCfg = cfg?.ai_providers?.amplify || {};

  const providers = {
    gemini: {
      url: String(gCfg.url || (legacyIsGemini && legacyUrl ? legacyUrl : DEFAULT_GEMINI_URL)).trim(),
      modelId: String(
        gCfg.model_id || (legacyIsGemini && legacyModel ? legacyModel : DEFAULT_GEMINI_MODEL)
      ).trim(),
    },
    amplify: {
      url: String(aCfg.url || (!legacyIsGemini && legacyUrl ? legacyUrl : DEFAULT_AMPLIFY_URL)).trim(),
      modelId: String(
        aCfg.model_id || (!legacyIsGemini && legacyModel ? legacyModel : DEFAULT_AMPLIFY_MODEL)
      ).trim(),
    },
  };

  return {
    provider,
    providers,
    url: providers[provider].url,
    modelId: providers[provider].modelId,
  };
}

function resolveActiveAiConfig(cfg) {
  return resolveAiProviders(cfg);
}

function buildSettingsPayload() {
  const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
  const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
  const slaPath = resolveSlaPath(cfg);
  const slaCfg = fs.existsSync(slaPath) ? yaml.load(fs.readFileSync(slaPath, 'utf8')) || {} : {};
  const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
  const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};

  const aiResolved = resolveAiProviders(cfg);

  const rtCfg = slaCfg?.response_time_sla || {};
  const rules = Array.isArray(slaCfg?.sla_rules) ? slaCfg.sla_rules : [];
  const erRule = rules.find((r) => r.metric === 'error_rate') || {};
  const tpsRule = rules.find((r) => r.metric === 'throughput') || {};
  const vuRule = rules.find((r) => r.metric === 'total_users') || {};

  const geminiKey = String(sec.gemini_api_key || '').trim();
  const amplifyToken = String(sec.amplify_token || '').trim();

  return {
    general: {
      project: String(cfg?.params?.project ?? ''),
      version: String(cfg?.params?.version ?? 'v2.0'),
      reportTheme: String(cfg?.params?.report_theme ?? 'cyber-slate') === 'light' ? 'light' : 'cyber-slate',
      displayTimezone: String(cfg?.timezone?.display_timezone ?? 'Pacific/Auckland'),
      showTimezoneAbbr: cfg?.timezone?.show_timezone_abbr !== false,
      databasePath: String(cfg?.database_path ?? 'Data/Performance_Vault.db'),
      slaFilePath: String(cfg?.sla_file_path ?? 'SLA/performance-sla.yaml'),
      outputDir: String(cfg?.output_dir ?? 'Reports'),
    },
    ai: {
      provider: aiResolved.provider,
      aiUrl: aiResolved.url,
      aiModelId: aiResolved.modelId,
      providers: aiResolved.providers,
      aiPromptTemplate: String(cfg.ai_prompt_template || ''),
      hasGeminiKey: Boolean(geminiKey),
      geminiKeyMasked: maskSecret(geminiKey),
      hasGeminiEnvVar: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
      hasAmplifyToken: Boolean(amplifyToken),
      amplifyTokenMasked: maskSecret(amplifyToken),
    },
    exclusions: {
      inclusions: Array.isArray(cfg.label_inclusions) ? cfg.label_inclusions.map(String) : [],
      labels: Array.isArray(cfg.label_exclusions) ? cfg.label_exclusions.map(String) : [],
      hardcoded: ['bzm - Parallel Controller'],
    },
    sla: {
      showOverallStatus: slaCfg?.show_overall_status !== false,
      responseTime: {
        enabled: rtCfg.enabled !== false,
        metric: String(rtCfg.metric || 'p95').toLowerCase() === 'p90' ? 'p90' : 'p95',
        defaultThreshold: Number(rtCfg.default_threshold) || 3000,
        tolerancePct: Number(rtCfg.tolerance_pct) || 0,
        overrides: Array.isArray(rtCfg.overrides)
          ? rtCfg.overrides
              .filter((o) => o && o.label && o.threshold != null)
              .map((o) => ({ label: String(o.label), threshold: Number(o.threshold) }))
          : [],
      },
      rules: {
        errorRate: {
          enabled: erRule.enabled !== false,
          threshold: erRule.threshold != null ? Number(erRule.threshold) : 1.0,
        },
        throughput: {
          enabled: tpsRule.enabled !== false,
          threshold: tpsRule.threshold != null ? Number(tpsRule.threshold) : 5.0,
        },
        totalUsers: {
          enabled: vuRule.enabled !== false,
          threshold: vuRule.threshold != null ? Number(vuRule.threshold) : 1,
        },
      },
    },
  };
}

app.get('/api/settings', requireAdmin, (_req, res) => {
  try {
    invalidateRunsCache();
    return res.json({ ok: true, settings: buildSettingsPayload() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to read settings.' });
  }
});

app.put('/api/settings', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
    const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};

    // 1. Update config.yaml (preserving untouched keys like tool_mappings, workload_profile, bin_size)
    if (body.general) {
      const g = body.general;
      cfg.params = cfg.params && typeof cfg.params === 'object' ? cfg.params : {};
      if (g.project !== undefined) cfg.params.project = String(g.project);
      if (g.version !== undefined) cfg.params.version = String(g.version || 'v2.0');
      if (g.reportTheme !== undefined) {
        cfg.params.report_theme = g.reportTheme === 'light' ? 'light' : 'cyber-slate';
      }
      cfg.timezone = cfg.timezone && typeof cfg.timezone === 'object' ? cfg.timezone : { source_timezone: 'UTC' };
      if (g.displayTimezone !== undefined) cfg.timezone.display_timezone = String(g.displayTimezone);
      if (g.showTimezoneAbbr !== undefined) cfg.timezone.show_timezone_abbr = Boolean(g.showTimezoneAbbr);
      if (g.databasePath && String(g.databasePath).trim()) cfg.database_path = String(g.databasePath).trim();
      if (g.slaFilePath && String(g.slaFilePath).trim()) cfg.sla_file_path = String(g.slaFilePath).trim();
      if (g.outputDir && String(g.outputDir).trim()) cfg.output_dir = String(g.outputDir).trim();
    }

    if (body.ai) {
      const a = body.ai;
      const prev = resolveAiProviders(cfg);
      const chosenProvider = a.provider === 'amplify' ? 'amplify' : a.provider === 'gemini' ? 'gemini' : prev.provider;
      const nextGemini = {
        url: String(a.providers?.gemini?.url ?? (chosenProvider === 'gemini' ? a.aiUrl : prev.providers.gemini.url) ?? DEFAULT_GEMINI_URL).trim() || DEFAULT_GEMINI_URL,
        model_id: String(a.providers?.gemini?.modelId ?? (chosenProvider === 'gemini' ? a.aiModelId : prev.providers.gemini.modelId) ?? DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL,
      };
      const nextAmplify = {
        url: String(a.providers?.amplify?.url ?? (chosenProvider === 'amplify' ? a.aiUrl : prev.providers.amplify.url) ?? DEFAULT_AMPLIFY_URL).trim() || DEFAULT_AMPLIFY_URL,
        model_id: String(a.providers?.amplify?.modelId ?? (chosenProvider === 'amplify' ? a.aiModelId : prev.providers.amplify.modelId) ?? DEFAULT_AMPLIFY_MODEL).trim() || DEFAULT_AMPLIFY_MODEL,
      };
      cfg.ai_provider = chosenProvider;
      cfg.ai_providers = { gemini: nextGemini, amplify: nextAmplify };
      cfg.ai_url = chosenProvider === 'gemini' ? nextGemini.url : nextAmplify.url;
      cfg.ai_model_id = chosenProvider === 'gemini' ? nextGemini.model_id : nextAmplify.model_id;
      if (a.aiPromptTemplate !== undefined && String(a.aiPromptTemplate).trim()) {
        cfg.ai_prompt_template = String(a.aiPromptTemplate);
      }
    }

    if (body.exclusions) {
      if (Array.isArray(body.exclusions.inclusions)) {
        cfg.label_inclusions = [...new Set(body.exclusions.inclusions.map((s) => String(s).trim()).filter(Boolean))];
      }
      if (Array.isArray(body.exclusions.labels)) {
        cfg.label_exclusions = [...new Set(body.exclusions.labels.map((s) => String(s).trim()).filter(Boolean))];
      }
    }

    atomicWriteYaml(
      cfgPath,
      cfg,
      '# Perf-Delta Configuration (managed by Perf-Delta Live Settings & Static Report Engine)'
    );

    // 2. Update SLA/performance-sla.yaml (preserving per-app overrides & descriptions)
    if (body.sla) {
      const s = body.sla;
      const slaPath = resolveSlaPath(cfg);
      const slaCfg = fs.existsSync(slaPath) ? yaml.load(fs.readFileSync(slaPath, 'utf8')) || {} : {};

      if (s.showOverallStatus !== undefined) {
        slaCfg.show_overall_status = Boolean(s.showOverallStatus);
      }

      const rules = Array.isArray(slaCfg.sla_rules) ? slaCfg.sla_rules : [];
      const upsertRule = (metric, defaults, incoming) => {
        if (!incoming) return;
        let existing = rules.find((r) => r.metric === metric);
        if (!existing) {
          existing = { metric, ...defaults };
          rules.push(existing);
        }
        if (incoming.enabled !== undefined) existing.enabled = Boolean(incoming.enabled);
        if (incoming.threshold !== undefined && Number.isFinite(Number(incoming.threshold))) {
          existing.threshold = Number(incoming.threshold);
        }
      };

      upsertRule('total_users', { label: 'Virtual Users', operator: '>=', description: 'Minimum virtual users.' }, s.rules?.totalUsers);
      upsertRule('error_rate', { label: 'Error Rate', operator: '<=', unit: '%', description: 'Max error rate (%).' }, s.rules?.errorRate);
      upsertRule('throughput', { label: 'Throughput', operator: '>=', unit: 'tps', description: 'Min throughput (req/s).' }, s.rules?.throughput);
      slaCfg.sla_rules = rules;

      if (s.responseTime) {
        const rt = s.responseTime;
        slaCfg.response_time_sla = slaCfg.response_time_sla && typeof slaCfg.response_time_sla === 'object'
          ? slaCfg.response_time_sla
          : { unit: 'ms' };
        if (rt.enabled !== undefined) slaCfg.response_time_sla.enabled = Boolean(rt.enabled);
        if (rt.metric !== undefined) {
          slaCfg.response_time_sla.metric = String(rt.metric).toLowerCase() === 'p90' ? 'p90' : 'p95';
        }
        if (rt.defaultThreshold !== undefined && Number.isFinite(Number(rt.defaultThreshold))) {
          slaCfg.response_time_sla.default_threshold = Math.max(1, Number(rt.defaultThreshold));
        }
        if (rt.tolerancePct !== undefined && Number.isFinite(Number(rt.tolerancePct))) {
          slaCfg.response_time_sla.tolerance_pct = Math.max(0, Number(rt.tolerancePct));
        }
        if (Array.isArray(rt.overrides)) {
          slaCfg.response_time_sla.overrides = rt.overrides
            .filter((o) => o && String(o.label || '').trim() && Number.isFinite(Number(o.threshold)))
            .map((o) => ({ label: String(o.label).trim(), threshold: Math.max(1, Number(o.threshold)) }));
        }
      }

      atomicWriteYaml(
        slaPath,
        slaCfg,
        '# Perf-Delta SLA Thresholds (managed by Perf-Delta Live Settings & Static Report Engine)'
      );
    }

    // 3. Update secrets.yaml only when keys are explicitly added or cleared
    if (body.secrets) {
      const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
      const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};
      let secDirty = false;

      if (body.secrets.clearGeminiKey) {
        delete sec.gemini_api_key;
        secDirty = true;
      } else if (typeof body.secrets.geminiApiKey === 'string' && body.secrets.geminiApiKey.trim()) {
        sec.gemini_api_key = body.secrets.geminiApiKey.trim();
        secDirty = true;
      }

      if (body.secrets.clearAmplifyToken) {
        delete sec.amplify_token;
        secDirty = true;
      } else if (typeof body.secrets.amplifyToken === 'string' && body.secrets.amplifyToken.trim()) {
        sec.amplify_token = body.secrets.amplifyToken.trim();
        secDirty = true;
      }

      if (secDirty) {
        atomicWriteYaml(secPath, sec, '# Perf-Delta Secrets (git-ignored — do not commit)');
      }
    }

    invalidateRunsCache();
    return res.json({ ok: true, settings: buildSettingsPayload() });
  } catch (err) {
    console.error('[dashboard-api] Save settings failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to save settings.' });
  }
});

app.post('/api/settings/test-ai', requireAdmin, async (req, res) => {
  const started = Date.now();
  try {
    const body = req.body || {};
    const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
    const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
    const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
    const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};

    const resolved = resolveAiProviders(cfg);
    const chosenProvider =
      body.provider === 'gemini' || body.provider === 'amplify'
        ? body.provider
        : resolved.provider;
    const useGemini = chosenProvider === 'gemini';
    const aiUrl = String(body.aiUrl || resolved.providers[chosenProvider].url).trim();
    const aiModel = String(body.aiModelId || resolved.providers[chosenProvider].modelId).trim();

    const apiKey = useGemini
      ? String(body.geminiApiKey || sec.gemini_api_key || process.env.GEMINI_API_KEY || '').trim()
      : String(body.amplifyToken || sec.amplify_token || '').trim();

    if (!apiKey) {
      return res.json({
        ok: false,
        provider: useGemini ? 'Gemini' : 'Amplify',
        model: aiModel,
        latencyMs: Date.now() - started,
        message: useGemini
          ? 'No Gemini API key entered or saved in secrets.yaml.'
          : 'No Amplify API token entered or saved in secrets.yaml.',
      });
    }

    if (useGemini) {
      const endpoint = aiUrl.includes(':generateContent')
        ? aiUrl.replace('{model}', aiModel)
        : `${aiUrl.replace(/\/+$/, '')}/${aiModel}:generateContent`;
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'Reply with exactly: OK' }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 16 },
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) {
        return res.json({
          ok: false,
          provider: 'Gemini',
          model: aiModel,
          latencyMs: Date.now() - started,
          message: `Gemini returned HTTP ${resp.status}. Check your API key and model ID.`,
        });
      }
      return res.json({
        ok: true,
        provider: 'Gemini',
        model: aiModel,
        latencyMs: Date.now() - started,
        message: `Connected to Gemini (${aiModel}) successfully.`,
      });
    }

    const resp = await fetch(aiUrl, {
      method: 'POST',
      headers: { accept: '*/*', token: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model_id: aiModel,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        parameters: { temperature: 0 },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      return res.json({
        ok: false,
        provider: 'Amplify',
        model: aiModel,
        latencyMs: Date.now() - started,
        message: `Amplify returned HTTP ${resp.status}. Check your token and model ID.`,
      });
    }
    return res.json({
      ok: true,
      provider: 'Amplify',
      model: aiModel,
      latencyMs: Date.now() - started,
      message: `Connected to Amplify (${aiModel}) successfully.`,
    });
  } catch (err) {
    return res.json({
      ok: false,
      provider: 'AI',
      model: '',
      latencyMs: Date.now() - started,
      message: err?.message || 'Connection test failed.',
    });
  }
});

// ============================================================
// DUCKDB DATABASE EXPLORER (Admin-only, Strictly Read-Only)
// ============================================================

function serializeDbCell(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') return Number(val);
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    if ('micros' in val) {
      return new Date(Number(val.micros) / 1000).toISOString();
    }
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return val;
}

function isReadOnlySql(rawSql) {
  const cleaned = String(rawSql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
  if (!cleaned) return { ok: false, reason: 'SQL query is empty.' };
  // Disallow stacked statements (semicolon followed by another statement)
  const withoutTrailingSemi = cleaned.replace(/;+\s*$/, '');
  if (/;/.test(withoutTrailingSemi)) {
    return { ok: false, reason: 'Only a single read-only SQL statement is allowed per execution.' };
  }
  if (!/^(SELECT|WITH|SHOW|DESCRIBE|DESC|PRAGMA|EXPLAIN|SUMMARIZE)\b/i.test(withoutTrailingSemi)) {
    return {
      ok: false,
      reason: 'Read-Only Explorer: only SELECT, WITH, SHOW, DESCRIBE, EXPLAIN, SUMMARIZE, or PRAGMA statements are permitted.',
    };
  }
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|ATTACH|DETACH|COPY)\b/i.test(withoutTrailingSemi)) {
    return {
      ok: false,
      reason: 'Write/DDL keywords are blocked in Read-Only Explorer mode.',
    };
  }
  return { ok: true, sql: withoutTrailingSemi };
}

app.get('/api/db/schema', requireAdmin, async (_req, res) => {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(503).json({ ok: false, error: 'DuckDB vault is unavailable.' });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
    conn = await instance.connect();
    const tblRows = await queryAll(conn, 'SHOW TABLES');
    const tables = [];
    for (const t of tblRows) {
      const name = String(t.name);
      const qName = `"${name.replace(/"/g, '""')}"`;
      const [descRows, cntRows] = await Promise.all([
        queryAll(conn, `DESCRIBE ${qName}`),
        queryAll(conn, `SELECT COUNT(*) AS cnt FROM ${qName}`),
      ]);
      tables.push({
        name,
        rowCount: cntRows.length > 0 ? toNum(cntRows[0].cnt, 0) : 0,
        columns: descRows.map((c) => ({
          name: String(c.column_name),
          type: String(c.column_type),
        })),
      });
    }
    return res.json({ ok: true, dbFile: path.basename(dbPath), tables });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to inspect schema.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.post('/api/db/query', requireAdmin, async (req, res) => {
  const started = Date.now();
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(503).json({ ok: false, error: 'DuckDB vault is unavailable.' });
  }
  const check = isReadOnlySql(req.body?.sql);
  if (!check.ok) {
    return res.status(400).json({ ok: false, error: check.reason });
  }
  const maxRows = Math.min(Math.max(Number(req.body?.maxRows) || 500, 1), 5000);

  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
    conn = await instance.connect();
    const rawRows = await queryAll(conn, check.sql);
    const totalFetched = rawRows.length;
    const truncated = totalFetched > maxRows;
    const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
    const columns = sliced.length > 0 ? Object.keys(sliced[0]) : [];
    const rows = sliced.map((r) => {
      const out = {};
      for (const col of columns) {
        out[col] = serializeDbCell(r[col]);
      }
      return out;
    });
    return res.json({
      ok: true,
      columns,
      rows,
      rowCount: rows.length,
      totalFetched,
      truncated,
      elapsedMs: Date.now() - started,
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err?.message || 'Query execution failed.',
      elapsedMs: Date.now() - started,
    });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

// ============================================================
// SINGLE-PORT STATIC UI HOSTING (serves dashboard-ui/dist)
// ============================================================

if (fs.existsSync(UI_DIST_DIR)) {
  app.use(express.static(UI_DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    return res.sendFile(path.join(UI_DIST_DIR, 'index.html'));
  });
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const list of Object.values(nets)) {
    if (!Array.isArray(list)) continue;
    for (const net of list) {
      if (net.family === 'IPv4' && !net.internal) {
        addrs.push(net.address);
      }
    }
  }
  return addrs;
}

app.listen(PORT, HOST, () => {
  const uiServed = fs.existsSync(UI_DIST_DIR);
  console.log(`>>> [Perf-Delta] Single-Port Server listening on http://localhost:${PORT}`);
  for (const ip of getLanAddresses()) {
    console.log(`>>> [Perf-Delta] LAN Share URL: http://${ip}:${PORT}`);
  }
  console.log(`>>> [Perf-Delta] Built UI (dashboard-ui/dist): ${uiServed ? 'SERVING' : 'NOT BUILT (run npm run build in dashboard-ui)'}`);
  console.log(`>>> [Perf-Delta] DuckDB Native Driver: ${DuckDBInstance ? 'ENABLED' : 'FALLBACK (vault-runs.json)'}`);
});
