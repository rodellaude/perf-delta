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
import {
  CANONICAL_MAPPING_FIELDS,
  inspectSampleFile,
  mergeToolProfiles,
  sanitizeProfileId,
} from './toolProfiles.js';
import {
  BUILTIN_PROVIDERS,
  defaultHeaderForAuthType,
  getEnvSecretForProvider,
  getStoredSecretForProvider,
  invokeAiCompletion,
  normalizeAuthType,
  normalizeFormat,
  resolveAiProviders,
  resolveProviderApiKey,
  sanitizeAiSummaryText,
  sanitizeProviderId,
} from './aiProviders.js';
import {
  parseConfluenceUrl,
  publishConfluencePage,
  testConfluenceConnection,
} from './confluenceClient.js';
import {
  sendPerfDeltaEmail,
  testSmtpConnection,
} from './emailClient.js';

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

  const tzCfg = cfg.timezone && typeof cfg.timezone === 'object' ? cfg.timezone : {};
  const timezone = {
    sourceTimezone: String(tzCfg.source_timezone || 'UTC').trim() || 'UTC',
    displayTimezone: String(tzCfg.display_timezone || 'Pacific/Auckland').trim() || 'Pacific/Auckland',
    showTimezoneAbbr: tzCfg.show_timezone_abbr !== false,
  };

  return {
    dbPath,
    excludedLabels,
    includedLabels,
    timezone,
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

function toRawEpochMs(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'bigint') return Number(val);
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'object' && 'micros' in val) {
    return Number(val.micros) / 1000;
  }
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

const tzFormatterCache = new Map();
function getTzOffsetMs(utcMs, timeZone) {
  if (!timeZone || timeZone.toUpperCase() === 'UTC') return 0;
  try {
    let dtf = tzFormatterCache.get(timeZone);
    if (!dtf) {
      dtf = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      tzFormatterCache.set(timeZone, dtf);
    }
    const parts = {};
    for (const p of dtf.formatToParts(new Date(utcMs))) {
      if (p.type !== 'literal') parts[p.type] = Number(p.value);
    }
    const h = parts.hour === 24 ? 0 : parts.hour;
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, h, parts.minute, parts.second);
    return asUtc - utcMs;
  } catch {
    return 0;
  }
}

function toDisplayWallDate(val, tz) {
  const rawMs = toRawEpochMs(val);
  const srcTz = tz?.sourceTimezone || 'UTC';
  const dispTz = tz?.displayTimezone || 'UTC';
  if (srcTz === dispTz) return new Date(rawMs);
  const srcOff1 = getTzOffsetMs(rawMs, srcTz);
  const trueUtcMs = rawMs - getTzOffsetMs(rawMs - srcOff1, srcTz);
  const dispOff = getTzOffsetMs(trueUtcMs, dispTz);
  return new Date(trueUtcMs + dispOff);
}

function toIso(val, tz) {
  const d = tz ? toDisplayWallDate(val, tz) : new Date(toRawEpochMs(val));
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function formatHms(isoOrVal, tz) {
  const d = tz ? toDisplayWallDate(isoOrVal, tz) : new Date(isoOrVal);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatHm(epochSec, tz) {
  const d = toDisplayWallDate(Number(epochSec) * 1000, tz);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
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

async function fetchRunsFromAggTables(conn, dbPath, excludedLabels, sla, timezone) {
  const exclSet = new Set(excludedLabels.map(String));
  const summaryRows = await queryAll(conn, `
    SELECT * FROM agg_run_summary
    ORDER BY start_time DESC NULLS LAST, sequence_num DESC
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
    const highTsCount = tsVus.filter((v) => v >= maxTsVu * 0.98).length;
    const rampThreshold = highTsCount >= 2 ? maxTsVu * 0.98 : maxTsVu * 0.95;
    const steadyFloor = maxTsVu * 0.95;
    const firstSteadyIdx = tsVus.findIndex((v) => v >= rampThreshold);
    let lastSteadyIdx = tsVus.length - 1;
    for (let i = tsVus.length - 1; i >= 0; i--) {
      if (tsVus[i] >= steadyFloor) {
        lastSteadyIdx = i;
        break;
      }
    }

    // Normalize agg_timeseries.bucket_ts if DuckDB's to_timestamp() shifted it by local OS TZ offset relative to start_time
    const rawStartMs = toRawEpochMs(r.start_time);
    const rawFirstBucketMs = tsRows.length > 0 ? toRawEpochMs(tsRows[0].bucket_ts) : rawStartMs;
    const rawDriftMs = rawFirstBucketMs - rawStartMs;
    const aggBucketOffsetMs =
      Math.abs(rawDriftMs) > 1800 * 1000
        ? Math.round(rawDriftMs / (900 * 1000)) * (900 * 1000)
        : 0;

    const timeSeries = tsRows.map((t, idx) => {
      const iso = toIso(toRawEpochMs(t.bucket_ts) - aggBucketOffsetMs, timezone);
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

    const storedToolId = sanitizeProfileId(r.tool_type) || 'jmeter';
    const storedToolLabel = storedToolId.toUpperCase();
    runs.push({
      id: `vault-${storedToolId}-${rid}`,
      name: `${r.project_name} - ${r.test_name} #${rid}`,
      source: 'duckdb-vault',
      tool: storedToolLabel,
      environment: `VAULT · ${storedToolLabel}`,
      startedAt: toIso(r.start_time, timezone),
      endedAt: toIso(r.end_time, timezone),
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
  const { dbPath, excludedLabels, includedLabels, sla, timezone } = loadConfig();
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
      const aggPayload = await fetchRunsFromAggTables(conn, dbPath, excludedLabels, sla, timezone);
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
          SUM(CASE WHEN NOT (${isPassExpr}) OR elapsed > (4 * (${thresholdExpr})) THEN 1 ELSE 0 END) AS apdex_frustrated,
          ${cols.has('tool_type') ? `COALESCE(MAX(NULLIF(TRIM(CAST(tool_type AS VARCHAR)), '')), '${toolLabel.toLowerCase()}')` : `'${toolLabel.toLowerCase()}'`} AS tool_type
        FROM ${tbl}
        WHERE 1=1 ${exclSql}
        GROUP BY run_id
        ORDER BY start_time DESC NULLS LAST, sequence_num DESC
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
            CAST(FLOOR(epoch(timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT) * 1000 AS bucket_ts,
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
        const highTsCount = tsVus.filter((v) => v >= maxTsVu * 0.98).length;
        const rampThreshold = highTsCount >= 2 ? maxTsVu * 0.98 : maxTsVu * 0.95;
        const steadyFloor = maxTsVu * 0.95;
        const firstSteadyIdx = tsVus.findIndex((v) => v >= rampThreshold);
        let lastSteadyIdx = tsVus.length - 1;
        for (let i = tsVus.length - 1; i >= 0; i--) {
          if (tsVus[i] >= steadyFloor) {
            lastSteadyIdx = i;
            break;
          }
        }

        const timeSeries = tsRows.map((t, idx) => {
          const iso = toIso(t.bucket_ts, timezone);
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

        const runToolId = sanitizeProfileId(r.tool_type) || toolLabel.toLowerCase();
        const runToolUpper = runToolId.toUpperCase();
        runs.push({
          id: `vault-${runToolId}-${rid}`,
          name: `${r.project_name} - ${r.test_name} #${rid}`,
          source: 'duckdb-vault',
          tool: runToolUpper,
          environment: `VAULT · ${runToolUpper}`,
          startedAt: toIso(r.start_time, timezone),
          endedAt: toIso(r.end_time, timezone),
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
app.disable('x-powered-by');

// Security headers for all responses
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Strict CORS allowlist: same-origin & CLI/curl requests (no Origin header) are always allowed;
// cross-origin browser requests are restricted to Vite dev server + optional PERF_DELTA_CORS_ORIGINS.
const ALLOWED_CORS_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  ...String(process.env.PERF_DELTA_CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
]);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || ALLOWED_CORS_ORIGINS.has(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '2mb' }));

// ============================================================
// AUTHENTICATION & ADMIN SESSION RBAC (Grafana-style Viewer + Admin)
// ============================================================

const SESSION_COOKIE = 'perf_delta_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const SESSIONS = new Map();

// Per-IP sliding-window rate limiter for Admin login/setup brute-force protection
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILURES = 10;
const AUTH_FAILURES = new Map();

function getClientIp(req) {
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function checkAuthRateLimit(req, res) {
  const ip = getClientIp(req);
  const now = Date.now();
  const list = (AUTH_FAILURES.get(ip) || []).filter((ts) => now - ts < AUTH_RATE_WINDOW_MS);
  if (list.length === 0) AUTH_FAILURES.delete(ip);
  else AUTH_FAILURES.set(ip, list);
  if (list.length >= AUTH_MAX_FAILURES) {
    const retryAfterSecs = Math.max(1, Math.ceil((AUTH_RATE_WINDOW_MS - (now - list[0])) / 1000));
    res.setHeader('Retry-After', String(retryAfterSecs));
    res.status(429).json({
      ok: false,
      error: `Too many failed authentication attempts. Please retry in ${Math.ceil(retryAfterSecs / 60)} minute(s).`,
    });
    return false;
  }
  return true;
}

function recordAuthFailure(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const list = (AUTH_FAILURES.get(ip) || []).filter((ts) => now - ts < AUTH_RATE_WINDOW_MS);
  list.push(now);
  AUTH_FAILURES.set(ip, list);
}

function clearAuthFailures(req) {
  AUTH_FAILURES.delete(getClientIp(req));
}

function isHttpsRequest(req) {
  return Boolean(req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');
}

function readSecrets() {
  const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
  return fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};
}

function writeSecrets(sec) {
  const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
  atomicWriteYaml(secPath, sec, '# Perf-Delta Secrets (git-ignored — do not commit)');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(secPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod
    }
  }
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
      try {
        map[k] = decodeURIComponent(v);
      } catch {
        map[k] = v;
      }
    }
  }
  return map;
}

function pruneExpiredSessions() {
  const now = Date.now();
  for (const [tok, sess] of SESSIONS.entries()) {
    if (now > sess.expiresAt) SESSIONS.delete(tok);
  }
  while (SESSIONS.size > MAX_SESSIONS) {
    const oldestKey = SESSIONS.keys().next().value;
    if (!oldestKey) break;
    SESSIONS.delete(oldestKey);
  }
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

function createSession(req, res, username) {
  pruneExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  SESSIONS.set(token, { username, expiresAt: Date.now() + SESSION_TTL_MS });
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax${secureFlag}; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return token;
}

function clearSession(req, res) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (token) SESSIONS.delete(token);
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax${secureFlag}; Path=/; Max-Age=0`);
}

function requireAdmin(req, res, next) {
  const sess = getSession(req);
  if (!sess) {
    return res.status(401).json({ ok: false, error: 'Admin authentication required.' });
  }
  req.adminUser = sess.username;
  return next();
}

function resolveWorkspaceThemes(cfg) {
  const validDark = ['cyber-slate', 'obsidian', 'midnight-indigo', 'coastal-dusk'];
  const validLight = ['soft-slate', 'warm-stone', 'sage-olive'];
  const rawReport = String(cfg?.params?.report_theme ?? '').trim().toLowerCase();
  const rawDark = String(cfg?.params?.dark_theme ?? '').trim().toLowerCase();
  const rawLight = String(cfg?.params?.light_theme ?? '').trim().toLowerCase();
  const darkTheme = validDark.includes(rawDark)
    ? rawDark
    : validDark.includes(rawReport)
    ? rawReport
    : 'cyber-slate';
  const lightTheme = validLight.includes(rawLight)
    ? rawLight
    : validLight.includes(rawReport)
    ? rawReport
    : 'soft-slate';
  return { darkTheme, lightTheme };
}

app.get('/api/auth/status', (req, res) => {
  const sec = readSecrets();
  const setupRequired = !Boolean(sec.admin_password_hash);
  const sess = getSession(req);
  const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
  const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
  return res.json({
    ok: true,
    authenticated: Boolean(sess),
    username: sess ? sess.username : null,
    setupRequired,
    themes: resolveWorkspaceThemes(cfg),
    aiChatbot: {
      enabled: cfg.ai_chatbot_enabled === true,
      allowViewers: cfg.ai_chatbot_allow_viewers === true,
    },
  });
});

app.post('/api/auth/setup', (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  try {
    const sec = readSecrets();
    if (sec.admin_password_hash) {
      recordAuthFailure(req);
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
    clearAuthFailures(req);
    createSession(req, res, username);
    return res.json({ ok: true, authenticated: true, username, setupRequired: false });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Admin setup failed.' });
  }
});

app.post('/api/auth/login', (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  try {
    const sec = readSecrets();
    if (!sec.admin_password_hash) {
      return res.status(400).json({ ok: false, error: 'Admin account not configured yet. Please complete first-time setup.' });
    }
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const expectedUser = String(sec.admin_username || 'admin').trim();
    if (username.toLowerCase() !== expectedUser.toLowerCase() || !verifyPassword(password, sec.admin_password_hash)) {
      recordAuthFailure(req);
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }
    clearAuthFailures(req);
    createSession(req, res, expectedUser);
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
    // Revoke all previously issued sessions on password rotation
    SESSIONS.clear();
    createSession(req, res, newUsername);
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
    if (/\.(csv|jtl|tsv|log)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Supported result files: .csv, .jtl, .tsv, .log'));
  },
  limits: { fileSize: 500 * 1024 * 1024, files: 30 },
});

app.post('/api/runs/inspect-path', requireAdmin, async (req, res) => {
  try {
    const rawTarget = String(req.body?.targetPath || req.body?.folderPath || '').trim().replace(/^"|"$/g, '');
    if (!rawTarget) {
      return res.status(400).json({ ok: false, error: 'Please enter a folder or result file (.csv, .jtl, .tsv, .log) path to preview.' });
    }
    if (!fs.existsSync(rawTarget)) {
      return res.status(400).json({ ok: false, error: `Path not found on server: ${rawTarget}` });
    }

    const stat = fs.statSync(rawTarget);
    let candidatePaths = [];
    if (stat.isFile()) {
      if (!/\.(csv|jtl|tsv|log)$/i.test(rawTarget)) {
        return res.status(400).json({ ok: false, error: `Selected file must be .csv, .jtl, .tsv, or .log: ${path.basename(rawTarget)}` });
      }
      candidatePaths = [rawTarget];
    } else if (stat.isDirectory()) {
      const csvNames = fs.readdirSync(rawTarget).filter((n) => /\.(csv|jtl|tsv|log)$/i.test(n)).sort();
      if (csvNames.length === 0) {
        return res.status(400).json({ ok: false, error: `No .csv, .jtl, .tsv, or .log files found in folder: ${rawTarget}` });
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
      } catch {
        // Non-5-segment filenames (e.g. k6-output.csv, simulation.log) are allowed via Manual Run Metadata
        return { name, sizeBytes, parsed: null, error: null };
      }
    });
    const needsManualMeta = files.some((f) => !f.parsed);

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
      needsManualMeta,
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err?.message || 'Failed to inspect path.' });
  }
});

app.post('/api/sources/inspect', requireAdmin, (req, res) => {
  csvUpload.single('file')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ ok: false, error: err.message || 'Sample file upload failed.' });
    }
    const f = req.file;
    if (!f) {
      return res.status(400).json({ ok: false, error: 'Please upload a sample .csv, .jtl, .tsv, or .log file.' });
    }
    try {
      const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
      const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
      const profiles = mergeToolProfiles(cfg);
      const info = inspectSampleFile(f.path, profiles);
      return res.json({ ok: true, fileName: f.originalname, ...info });
    } catch (inspectErr) {
      return res.status(400).json({ ok: false, error: inspectErr?.message || 'Failed to inspect sample file.' });
    } finally {
      try {
        if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
      } catch {
        // ignore temp cleanup
      }
    }
  });
});

app.post('/api/runs/register', requireAdmin, (req, res) => {
  const isMultipart = /multipart\/form-data/i.test(String(req.headers['content-type'] || ''));
  const handleRegister = async (uploadedFiles) => {
    const tempPaths = (uploadedFiles || []).map((f) => f.path);
    try {
      const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
      const config = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
      const { dbPath } = loadConfig();
      const rawTool = String(req.body?.toolType || config.tool_type || 'jmeter').trim().toLowerCase();
      const toolType = rawTool === 'auto' ? 'auto' : sanitizeProfileId(rawTool) || 'jmeter';
      const replaceExisting =
        req.body?.replaceExisting === true ||
        String(req.body?.replaceExisting || '').trim().toLowerCase() === 'true';
      const labelFilterParam = String(req.body?.labelFilterParam || '').trim();
      const metadataOverride = {
        projectName: String(req.body?.projectName || '').trim(),
        testName: String(req.body?.testName || '').trim(),
        appName: String(req.body?.appName || '').trim(),
        runId: String(req.body?.runId || '').trim(),
      };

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
          if (!/\.(csv|jtl|tsv|log)$/i.test(target)) {
            return res.status(400).json({ ok: false, error: `Unsupported file type: ${path.basename(target)} (expected .csv, .jtl, .tsv, or .log)` });
          }
          filesToIngest = [{ filePath: target, originalName: path.basename(target) }];
        } else if (stat.isDirectory()) {
          const csvs = fs.readdirSync(target).filter((n) => /\.(csv|jtl|tsv|log)$/i.test(n)).sort();
          if (csvs.length === 0) {
            return res.status(400).json({ ok: false, error: `No .csv/.jtl/.tsv/.log files found in: ${target}` });
          }
          filesToIngest = csvs.map((name) => ({
            filePath: path.join(target, name),
            originalName: name,
          }));
        } else {
          return res.status(400).json({ ok: false, error: `Invalid folder or result file path: ${target}` });
        }
      } else {
        return res.status(400).json({ ok: false, error: 'Upload at least one result file or specify a folder/file path.' });
      }

      const result = await registerCsvFiles({
        files: filesToIngest,
        toolType,
        dbPath,
        config,
        labelFilterParam,
        replaceExisting,
        metadataOverride,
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
        if (Array.isArray(req.files)) {
          for (const f of req.files) {
            try { if (f?.path && fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch { /* ignore */ }
          }
        }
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
  const rawRunId = fullId.replace(/^vault-[a-z0-9_]+-/i, '').trim();
  if (!rawRunId) {
    return res.status(400).json({ ok: false, error: 'Invalid runId.' });
  }

  let instance = null;
  let conn = null;
  let txOpen = false;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await conn.run('BEGIN TRANSACTION');
    txOpen = true;
    const existingTables = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const ridEsc = rawRunId.replace(/'/g, "''");
    const fullEsc = fullId.replace(/'/g, "''");
    const ridRegex = rawRunId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "''");
    const runMatchSql = (col) =>
      `(${col} = '${ridEsc}' OR ${col} = '${fullEsc}' OR regexp_matches(${col}, '^vault-[a-z0-9_]+-${ridRegex}$', 'i'))`;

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
        `DELETE FROM ai_summaries WHERE ${runMatchSql('run_id')} OR ${runMatchSql('baseline_run_id')}`
      );
      tablesCleared.push('ai_summaries');
    }
    if (existingTables.includes('diagnostic_charts')) {
      await conn.run(`DELETE FROM diagnostic_charts WHERE ${runMatchSql('run_id')}`);
      tablesCleared.push('diagnostic_charts');
    }
    if (existingTables.includes('diagnostic_charts_settings')) {
      await conn.run(`DELETE FROM diagnostic_charts_settings WHERE ${runMatchSql('run_id')}`);
      tablesCleared.push('diagnostic_charts_settings');
    }
    await conn.run('COMMIT');
    txOpen = false;
    await conn.run('CHECKPOINT;');
    invalidateRunsCache();
    console.log(`[dashboard-api] Admin '${req.adminUser}' deleted run '${rawRunId}' from ${tablesCleared.join(', ')}`);
    return res.json({ ok: true, deletedRunId: rawRunId, tablesCleared });
  } catch (err) {
    if (txOpen && conn) {
      try { await conn.run('ROLLBACK'); } catch { /* ignore */ }
    }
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
  const { dbPath, excludedLabels, includedLabels, timezone } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ timeSeries: [] });
  }
  const rawRunId = String(req.params.runId || '').replace(/^vault-[a-z0-9_]+-/i, '');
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
        CAST(FLOOR(epoch(timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT) * 1000 AS bucket_ts,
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

    const scopedVus = tsRows.map((t) => toNum(t.active_vus, 1));
    const maxScopedVu = Math.max(...scopedVus, 1);
    const highScopedCount = scopedVus.filter((v) => v >= maxScopedVu * 0.98).length;
    const scopedRampThreshold = highScopedCount >= 2 ? maxScopedVu * 0.98 : maxScopedVu * 0.95;
    const scopedSteadyFloor = maxScopedVu * 0.95;
    const firstScopedSteadyIdx = scopedVus.findIndex((v) => v >= scopedRampThreshold);
    let lastScopedSteadyIdx = scopedVus.length - 1;
    for (let i = scopedVus.length - 1; i >= 0; i--) {
      if (scopedVus[i] >= scopedSteadyFloor) {
        lastScopedSteadyIdx = i;
        break;
      }
    }

    const timeSeries = tsRows.map((t, idx) => {
      const iso = toIso(t.bucket_ts, timezone);
      const samples = toNum(t.samples, 1);
      let phase = 'steady';
      if (firstScopedSteadyIdx > 0 && idx < firstScopedSteadyIdx) phase = 'ramp-up';
      else if (lastScopedSteadyIdx < tsRows.length - 1 && idx > lastScopedSteadyIdx) phase = 'ramp-down';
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
        phase,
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
  const rawRunId = fullCurrentId.replace(/^vault-[a-z0-9_]+-/i, '');
  const parsedBin = Math.round(Number(req.query.binMs));
  const binMs = Number.isFinite(parsedBin) ? Math.min(10000, Math.max(10, parsedBin)) : 250;
  const rawCap = String(req.query.capMode || 'auto').toLowerCase();
  const capMode = rawCap === 'sla2x' || rawCap === 'none' ? rawCap : 'auto';
  const rawLegend = String(req.query.legendBy || 'testId').trim();
  const legendBy =
    rawLegend === 'app' || rawLegend === 'scenario' || rawLegend === 'transaction'
      ? rawLegend
      : 'testId';

  const rawBaselineIds = parseListParam(req.query.baselineIds ?? req.query.baselines);
  const seenBaseRaw = new Set([rawRunId]);
  const baselineEntries = [];
  for (const fullId of rawBaselineIds) {
    const cleanRaw = String(fullId).replace(/^vault-[a-z0-9_]+-/i, '');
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
    const txExpr = "COALESCE(NULLIF(TRIM(CAST(label AS VARCHAR)), ''), 'Unknown Transaction')";
    const cardAppExpr = legendBy === 'app' ? "'All Applications'" : appExpr;
    const seriesExpr =
      legendBy === 'app'
        ? appExpr
        : legendBy === 'scenario'
        ? scenExpr
        : legendBy === 'transaction'
        ? txExpr
        : null;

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
          ${cardAppExpr} AS app_name,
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
      seriesExpr
        ? queryAll(
            conn,
            `
            SELECT
              CAST(run_id AS VARCHAR) AS run_id,
              ${cardAppExpr} AS app_name,
              CAST(FLOOR(GREATEST(elapsed, 0) / ${binMs}) * ${binMs} AS BIGINT) AS bin_start,
              ${seriesExpr} AS series_name,
              COUNT(*) AS tx_count,
              SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) AS error_count
            FROM ${tbl}
            WHERE ${where}
            GROUP BY 1, 2, 3, 4
            ORDER BY 1, 2, 3 ASC
          `
          )
        : queryAll(
            conn,
            `
            SELECT
              CAST(run_id AS VARCHAR) AS run_id,
              ${cardAppExpr} AS app_name,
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

    const LEGEND_PALETTE = [
      '#06B6D4',
      '#A855F7',
      '#F59E0B',
      '#10B981',
      '#EC4899',
      '#6366F1',
      '#14B8A6',
      '#F97316',
    ];
    const MAX_LEGEND_SERIES = 8;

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
    const seriesTotalsByApp = new Map(); // appName -> Map(seriesName -> totalCount)
    for (const row of binRows) {
      const appName = String(row.app_name || 'Default App');
      const key = `${String(row.run_id)}|${appName}`;
      if (!binsByKey.has(key)) binsByKey.set(key, []);
      const txCount = toNum(row.tx_count, 0);
      const sName = seriesExpr ? String(row.series_name || 'Unknown') : null;
      binsByKey.get(key).push({
        binStart: toNum(row.bin_start, 0),
        seriesName: sName,
        count: txCount,
        errorCount: toNum(row.error_count, 0),
      });
      if (sName) {
        if (!seriesTotalsByApp.has(appName)) seriesTotalsByApp.set(appName, new Map());
        const m = seriesTotalsByApp.get(appName);
        m.set(sName, (m.get(sName) || 0) + txCount);
      }
    }

    const buildLegendForApp = (appName) => {
      if (!seriesExpr) return { seriesList: [], nameToKey: new Map() };
      const totals = seriesTotalsByApp.get(appName);
      if (!totals || totals.size === 0) return { seriesList: [], nameToKey: new Map() };
      const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
      const top = sorted.slice(0, MAX_LEGEND_SERIES);
      const rest = sorted.slice(MAX_LEGEND_SERIES);
      const seriesList = top.map(([label], idx) => ({
        key: `s${idx}`,
        label,
        color: LEGEND_PALETTE[idx % LEGEND_PALETTE.length],
      }));
      const nameToKey = new Map();
      top.forEach(([label], idx) => nameToKey.set(label, `s${idx}`));
      if (rest.length > 0) {
        seriesList.push({
          key: 's_other',
          label: `Other (${rest.length})`,
          color: '#64748B',
        });
        rest.forEach(([label]) => nameToKey.set(label, 's_other'));
      }
      return { seriesList, nameToKey };
    };

    const buildAlignedBins = (
      rawBins,
      totalSamples,
      effectiveMaxMs,
      includeOverflow,
      seriesList,
      nameToKey
    ) => {
      const safeTotal = Math.max(totalSamples, 1);
      const bucketMap = new Map();
      let overflowCount = 0;
      let overflowErr = 0;
      const overflowBreakdown = {};

      for (const b of rawBins) {
        const sKey = b.seriesName ? nameToKey.get(b.seriesName) || 's_other' : null;
        if (b.binStart >= effectiveMaxMs) {
          overflowCount += b.count;
          overflowErr += b.errorCount;
          if (sKey) overflowBreakdown[sKey] = (overflowBreakdown[sKey] || 0) + b.count;
        } else {
          const prev = bucketMap.get(b.binStart) || { count: 0, errorCount: 0, breakdown: {} };
          prev.count += b.count;
          prev.errorCount += b.errorCount;
          if (sKey) prev.breakdown[sKey] = (prev.breakdown[sKey] || 0) + b.count;
          bucketMap.set(b.binStart, prev);
        }
      }

      const toBreakdownPct = (bd) => {
        const out = {};
        for (const s of seriesList) {
          const c = bd[s.key] || 0;
          out[s.key] = Number(((c / safeTotal) * 100).toFixed(2));
        }
        return out;
      };
      const normalizeBreakdown = (bd) => {
        const out = {};
        for (const s of seriesList) {
          out[s.key] = bd[s.key] || 0;
        }
        return out;
      };

      const bins = [];
      let cumulative = 0;
      for (let start = 0; start < effectiveMaxMs; start += binMs) {
        const hit = bucketMap.get(start) || { count: 0, errorCount: 0, breakdown: {} };
        cumulative += hit.count;
        const end = start + binMs;
        const binObj = {
          binStart: start,
          binEnd: end,
          label: `${start.toLocaleString()}–${end.toLocaleString()}`,
          count: hit.count,
          errorCount: hit.errorCount,
          pct: Number(((hit.count / safeTotal) * 100).toFixed(2)),
          cumulativePct: Number(((cumulative / safeTotal) * 100).toFixed(2)),
          isOverflow: false,
        };
        if (seriesList.length > 0) {
          binObj.breakdown = normalizeBreakdown(hit.breakdown);
          binObj.breakdownPct = toBreakdownPct(hit.breakdown);
        }
        bins.push(binObj);
      }

      if (includeOverflow) {
        cumulative += overflowCount;
        const ovObj = {
          binStart: effectiveMaxMs,
          binEnd: null,
          label: `≥ ${effectiveMaxMs.toLocaleString()}`,
          count: overflowCount,
          errorCount: overflowErr,
          pct: Number(((overflowCount / safeTotal) * 100).toFixed(2)),
          cumulativePct: Number(((cumulative / safeTotal) * 100).toFixed(2)),
          isOverflow: true,
        };
        if (seriesList.length > 0) {
          ovObj.breakdown = normalizeBreakdown(overflowBreakdown);
          ovObj.breakdownPct = toBreakdownPct(overflowBreakdown);
        }
        bins.push(ovObj);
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

      const { seriesList, nameToKey } = buildLegendForApp(appName);
      const totalSamples = s ? toNum(s.total_samples, 0) : 0;
      const bins = buildAlignedBins(
        curRawBins,
        totalSamples,
        effectiveMaxMs,
        anyOverflow,
        seriesList,
        nameToKey
      );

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
          bins: buildAlignedBins(
            bRawBins,
            bSamples,
            effectiveMaxMs,
            anyOverflow,
            seriesList,
            nameToKey
          ),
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
        legendSeries: seriesList,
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
      legendBy,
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
// ADMIN DIAGNOSTIC THROUGHPUT (By Application, Configurable Bucket + Multi-Baseline)
// ============================================================
app.get('/api/runs/:runId/throughput', requireAdmin, async (req, res) => {
  const { dbPath, excludedLabels, includedLabels, timezone } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }

  const fullCurrentId = String(req.params.runId || '');
  const rawRunId = fullCurrentId.replace(/^vault-[a-z0-9_]+-/i, '');
  const parsedBucket = Math.round(Number(req.query.bucketSecs));
  const bucketSecs = Number.isFinite(parsedBucket) ? Math.min(3600, Math.max(1, parsedBucket)) : 60;
  const xMode = String(req.query.xMode || 'elapsed').toLowerCase() === 'clock' ? 'clock' : 'elapsed';
  const rawLegend = String(req.query.legendBy || 'testId').trim();
  const legendBy =
    rawLegend === 'app' || rawLegend === 'scenario' || rawLegend === 'transaction'
      ? rawLegend
      : 'testId';

  const rawBaselineIds = parseListParam(req.query.baselineIds ?? req.query.baselines);
  const seenBaseRaw = new Set([rawRunId]);
  const baselineEntries = [];
  for (const fullId of rawBaselineIds) {
    const cleanRaw = String(fullId).replace(/^vault-[a-z0-9_]+-/i, '');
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

  const fmtElapsed = (secs) => {
    const s = Math.max(0, Math.floor(Number(secs) || 0));
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (hh > 0) {
      return `+${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    }
    return `+${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  };

  const fmtClock = (epochSec) => {
    if (bucketSecs < 60) {
      return formatHms(Number(epochSec) * 1000, timezone);
    }
    return formatHm(Number(epochSec), timezone);
  };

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
        bucketSecs,
        xMode,
        legendBy,
        apps: [],
      });
    }

    const allRawIds = [rawRunId, ...baselineEntries.map((b) => b.rawId)];
    const runIdListSql = allRawIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const appExpr = "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'Default App')";
    const scenExpr = "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')";
    const txExpr = "COALESCE(NULLIF(TRIM(CAST(label AS VARCHAR)), ''), 'Unknown Transaction')";
    const cardAppExpr = legendBy === 'app' ? "'All Applications'" : appExpr;
    const seriesExpr =
      legendBy === 'app'
        ? appExpr
        : legendBy === 'scenario'
        ? scenExpr
        : legendBy === 'transaction'
        ? txExpr
        : null;

    let where = `CAST(run_id AS VARCHAR) IN (${runIdListSql}) AND timestamp IS NOT NULL`;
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

    // Fetch per-run start/end bounds and bucketed counts in parallel
    const [runBoundRows, bucketRows] = await Promise.all([
      queryAll(
        conn,
        `
        SELECT
          CAST(run_id AS VARCHAR) AS run_id,
          ${cardAppExpr} AS app_name,
          COUNT(*) AS total_samples,
          MIN(epoch(timestamp)) AS min_epoch,
          MAX(epoch(timestamp)) AS max_epoch
        FROM ${tbl}
        WHERE ${where}
        GROUP BY 1, 2
        `
      ),
      queryAll(
        conn,
        `
        WITH run_starts AS (
          SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1
        )
        SELECT
          CAST(t.run_id AS VARCHAR) AS run_id,
          ${cardAppExpr.replace(/app_name/g, 't.app_name')} AS app_name,
          ${seriesExpr ? `${seriesExpr.replace(/app_name/g, 't.app_name').replace(/thread_group/g, 't.thread_group').replace(/label/g, 't.label')} AS series_name,` : ''}
          CAST(FLOOR(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0) / ${bucketSecs}) AS BIGINT) AS elapsed_idx,
          CAST(FLOOR(epoch(t.timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT) AS clock_epoch,
          COUNT(*) AS tx_count,
          SUM(CASE WHEN ${isPassExpr.replace(/success/g, 't.success')} THEN 0 ELSE 1 END) AS err_count
        FROM ${tbl} t
        JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
        WHERE ${where.replace(/\brun_id\b/g, 't.run_id').replace(/\btimestamp\b/g, 't.timestamp').replace(/\blabel\b/g, 't.label').replace(/\bapp_name\b/g, 't.app_name').replace(/\bthread_group\b/g, 't.thread_group')}
        GROUP BY 1, 2, ${seriesExpr ? '3, 4, 5' : '3, 4'}
        ORDER BY 1, 2, ${seriesExpr ? '4' : '3'}
        `
      ),
    ]);

    const LEGEND_PALETTE = [
      '#06B6D4', '#A855F7', '#F59E0B', '#10B981', '#EC4899',
      '#3B82F6', '#F97316', '#14B8A6', '#EAB308', '#8B5CF6',
      '#EF4444', '#84CC16',
    ];
    const MAX_LEGEND_SERIES = 10;

    // Group bounds and buckets by appName -> runId
    const boundsByAppRun = new Map();
    const appOrder = [];
    const seenApps = new Set();
    for (const r of runBoundRows) {
      const rid = String(r.run_id);
      const appName = String(r.app_name || 'Default App');
      if (!seenApps.has(appName)) {
        seenApps.add(appName);
        appOrder.push(appName);
      }
      boundsByAppRun.set(`${appName}||${rid}`, {
        totalSamples: toNum(r.total_samples, 0),
        minEpoch: toNum(r.min_epoch, 0),
        maxEpoch: toNum(r.max_epoch, 0),
      });
    }

    const rawBucketsByAppRun = new Map();
    const seriesTotalsByApp = new Map();
    for (const r of bucketRows) {
      const rid = String(r.run_id);
      const appName = String(r.app_name || 'Default App');
      const key = `${appName}||${rid}`;
      if (!rawBucketsByAppRun.has(key)) rawBucketsByAppRun.set(key, []);
      const count = toNum(r.tx_count, 0);
      const errCount = toNum(r.err_count, 0);
      const seriesName = seriesExpr ? String(r.series_name || 'Unknown') : null;
      rawBucketsByAppRun.get(key).push({
        elapsedIdx: toNum(r.elapsed_idx, 0),
        clockEpoch: toNum(r.clock_epoch, 0),
        count,
        errCount,
        seriesName,
      });
      if (seriesName) {
        if (!seriesTotalsByApp.has(appName)) seriesTotalsByApp.set(appName, new Map());
        const m = seriesTotalsByApp.get(appName);
        m.set(seriesName, (m.get(seriesName) || 0) + count);
      }
    }

    const buildLegendForApp = (appName) => {
      if (!seriesExpr) return { seriesList: [], nameToKey: new Map() };
      const totals = seriesTotalsByApp.get(appName);
      if (!totals || totals.size === 0) return { seriesList: [], nameToKey: new Map() };
      const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
      const top = sorted.slice(0, MAX_LEGEND_SERIES);
      const rest = sorted.slice(MAX_LEGEND_SERIES);
      const seriesList = top.map(([label], idx) => ({
        key: `s${idx}`,
        label,
        color: LEGEND_PALETTE[idx % LEGEND_PALETTE.length],
      }));
      const nameToKey = new Map();
      top.forEach(([label], idx) => nameToKey.set(label, `s${idx}`));
      if (rest.length > 0) {
        seriesList.push({
          key: 's_other',
          label: `Other (${rest.length})`,
          color: '#64748B',
        });
        rest.forEach(([label]) => nameToKey.set(label, 's_other'));
      }
      return { seriesList, nameToKey };
    };

    const buildSeriesPoints = (rawList, allKeys, isClock, seriesList, nameToKey) => {
      const bucketMap = new Map();
      for (const b of rawList) {
        const bKey = isClock ? b.clockEpoch : b.elapsedIdx;
        if (!bucketMap.has(bKey)) {
          bucketMap.set(bKey, {
            elapsedIdx: b.elapsedIdx,
            clockEpoch: b.clockEpoch,
            count: 0,
            errCount: 0,
            breakdown: {},
          });
        }
        const entry = bucketMap.get(bKey);
        entry.count += b.count;
        entry.errCount += b.errCount;
        if (b.seriesName) {
          const sKey = nameToKey.get(b.seriesName) || 's_other';
          entry.breakdown[sKey] = (entry.breakdown[sKey] || 0) + b.count;
        }
      }

      const keysToUse = allKeys && allKeys.length > 0 ? allKeys : [...bucketMap.keys()].sort((a, b) => a - b);
      let peakBucketCount = 0;
      const points = keysToUse.map((k, idx) => {
        const found = bucketMap.get(k);
        const count = found ? found.count : 0;
        const errCount = found ? found.errCount : 0;
        if (count > peakBucketCount) peakBucketCount = count;
        const tps = Number((count / bucketSecs).toFixed(2));
        const tpm = Number(((count / bucketSecs) * 60).toFixed(1));
        const elapsedSecs = isClock ? idx * bucketSecs : k * bucketSecs;
        const pt = {
          bucketIdx: isClock ? idx : k,
          elapsedSecs,
          label: isClock ? fmtClock(k) : fmtElapsed(elapsedSecs),
          count,
          tps,
          tpm,
          errorCount: errCount,
        };
        if (seriesList.length > 0) {
          const bd = {};
          for (const s of seriesList) {
            bd[s.key] = found?.breakdown?.[s.key] || 0;
          }
          pt.breakdown = bd;
        }
        return pt;
      });
      return { points, peakBucketCount };
    };

    const apps = appOrder.map((appName) => {
      const { seriesList, nameToKey } = buildLegendForApp(appName);
      const curRaw = rawBucketsByAppRun.get(`${appName}||${rawRunId}`) || [];
      const curBounds = boundsByAppRun.get(`${appName}||${rawRunId}`) || {
        totalSamples: 0,
        minEpoch: 0,
        maxEpoch: 0,
      };

      // Build unified elapsed axis across current + baselines when xMode === 'elapsed'
      let sharedElapsedKeys = null;
      if (xMode === 'elapsed') {
        let maxIdx = 0;
        for (const rid of allRawIds) {
          const list = rawBucketsByAppRun.get(`${appName}||${rid}`) || [];
          for (const b of list) {
            if (b.elapsedIdx > maxIdx) maxIdx = b.elapsedIdx;
          }
        }
        sharedElapsedKeys = [];
        for (let i = 0; i <= maxIdx; i++) sharedElapsedKeys.push(i);
      }

      const curBuilt = buildSeriesPoints(
        curRaw,
        xMode === 'elapsed' ? sharedElapsedKeys : null,
        xMode === 'clock',
        seriesList,
        nameToKey
      );
      const curDur = Math.max(bucketSecs, Math.round(curBounds.maxEpoch - curBounds.minEpoch));
      const curAvgTps = curDur > 0 ? Number((curBounds.totalSamples / curDur).toFixed(2)) : 0;
      const curPeakTps = Number((curBuilt.peakBucketCount / bucketSecs).toFixed(2));
      const curAvgTpm = Number((curAvgTps * 60).toFixed(1));
      const curPeakTpm = Number((curPeakTps * 60).toFixed(1));

      const baselines = baselineEntries
        .map((be) => {
          const bBounds = boundsByAppRun.get(`${appName}||${be.rawId}`);
          const bRaw = rawBucketsByAppRun.get(`${appName}||${be.rawId}`) || [];
          if (!bBounds || bBounds.totalSamples === 0) return null;
          const bBuilt = buildSeriesPoints(
            bRaw,
            xMode === 'elapsed' ? sharedElapsedKeys : null,
            xMode === 'clock',
            seriesList,
            nameToKey
          );
          const bDur = Math.max(bucketSecs, Math.round(bBounds.maxEpoch - bBounds.minEpoch));
          const bAvgTps = bDur > 0 ? Number((bBounds.totalSamples / bDur).toFixed(2)) : 0;
          const bPeakTps = Number((bBuilt.peakBucketCount / bucketSecs).toFixed(2));
          return {
            runId: be.runId,
            label: be.label,
            totalSamples: bBounds.totalSamples,
            durationSecs: bDur,
            avgTps: bAvgTps,
            peakTps: bPeakTps,
            avgTpm: Number((bAvgTps * 60).toFixed(1)),
            peakTpm: Number((bPeakTps * 60).toFixed(1)),
            points: bBuilt.points,
          };
        })
        .filter(Boolean);

      return {
        appName,
        totalSamples: curBounds.totalSamples,
        durationSecs: curDur,
        avgTps: curAvgTps,
        peakTps: curPeakTps,
        avgTpm: curAvgTpm,
        peakTpm: curPeakTpm,
        legendSeries: seriesList,
        points: curBuilt.points,
        baselines,
      };
    });

    return res.json({
      ok: true,
      runId: fullCurrentId,
      baselineRunIds: baselineEntries.map((b) => b.runId),
      bucketSecs,
      xMode,
      legendBy,
      apps,
    });
  } catch (err) {
    console.error('[dashboard-api] Throughput query failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Throughput query failed.' });
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
});

// ============================================================
// ADMIN DIAGNOSTIC RESPONSE TIME OVER TIME (Aggregated Line & Non-Aggregated Raw Scatter)
// ============================================================
app.get('/api/runs/:runId/rt-over-time', requireAdmin, async (req, res) => {
  const { dbPath, excludedLabels, includedLabels, timezone } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }

  const fullCurrentId = String(req.params.runId || '');
  const rawRunId = fullCurrentId.replace(/^vault-[a-z0-9_]+-/i, '');
  const granularity = String(req.query.granularity || 'aggregated').toLowerCase() === 'raw' ? 'raw' : 'aggregated';
  const parsedBucket = Math.round(Number(req.query.bucketSecs));
  const bucketSecs = Number.isFinite(parsedBucket) ? Math.min(3600, Math.max(1, parsedBucket)) : 60;
  const parsedMaxPts = Math.round(Number(req.query.maxPoints));
  const maxPoints = Number.isFinite(parsedMaxPts) ? Math.min(5000, Math.max(500, parsedMaxPts)) : 2000;
  const xMode = String(req.query.xMode || 'elapsed').toLowerCase() === 'clock' ? 'clock' : 'elapsed';
  const rawLegend = String(req.query.legendBy || 'testId').trim();
  const legendBy =
    rawLegend === 'app' || rawLegend === 'scenario' || rawLegend === 'transaction' || rawLegend === 'status'
      ? rawLegend
      : 'testId';

  const rawBaselineIds = parseListParam(req.query.baselineIds ?? req.query.baselines);
  const seenBaseRaw = new Set([rawRunId]);
  const baselineEntries = [];
  for (const fullId of rawBaselineIds) {
    const cleanRaw = String(fullId).replace(/^vault-[a-z0-9_]+-/i, '');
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

  const fmtElapsed = (secs) => {
    const s = Math.max(0, Math.floor(Number(secs) || 0));
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (hh > 0) {
      return `+${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    }
    return `+${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  };

  const fmtClock = (epochSec, showSecs = false) => {
    if (showSecs) {
      return formatHms(Number(epochSec) * 1000, timezone);
    }
    return formatHm(Number(epochSec), timezone);
  };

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
        granularity,
        bucketSecs,
        maxPoints,
        xMode,
        legendBy,
        apps: [],
      });
    }

    const allRawIds = [rawRunId, ...baselineEntries.map((b) => b.rawId)];
    const runIdListSql = allRawIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const appExpr = "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'Default App')";
    const scenExpr = "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')";
    const txExpr = "COALESCE(NULLIF(TRIM(CAST(label AS VARCHAR)), ''), 'Unknown Transaction')";
    const cardAppExpr = legendBy === 'app' ? "'All Applications'" : appExpr;
    const seriesExpr =
      legendBy === 'app'
        ? appExpr
        : legendBy === 'scenario'
        ? scenExpr
        : legendBy === 'transaction'
        ? txExpr
        : legendBy === 'status'
        ? `CASE WHEN ${isPassExpr} THEN 'Pass' ELSE 'Fail' END`
        : null;

    let where = `CAST(run_id AS VARCHAR) IN (${runIdListSql}) AND timestamp IS NOT NULL AND elapsed IS NOT NULL`;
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

    const whereT = where
      .replace(/\brun_id\b/g, 't.run_id')
      .replace(/\btimestamp\b/g, 't.timestamp')
      .replace(/\belapsed\b/g, 't.elapsed')
      .replace(/\blabel\b/g, 't.label')
      .replace(/\bapp_name\b/g, 't.app_name')
      .replace(/\bthread_group\b/g, 't.thread_group');

    const statRows = await queryAll(
      conn,
      `
      SELECT
        CAST(run_id AS VARCHAR) AS run_id,
        ${cardAppExpr} AS app_name,
        COUNT(*) AS total_samples,
        ROUND(MIN(GREATEST(elapsed, 0)), 1) AS min_ms,
        ROUND(AVG(GREATEST(elapsed, 0)), 1) AS avg_ms,
        ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.50), 1) AS p50_ms,
        ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.90), 1) AS p90_ms,
        ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.95), 1) AS p95_ms,
        ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.99), 1) AS p99_ms,
        ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.995), 1) AS p995_ms,
        ROUND(MAX(GREATEST(elapsed, 0)), 1) AS max_ms,
        MIN(epoch(timestamp)) AS min_epoch,
        MAX(epoch(timestamp)) AS max_epoch
      FROM ${tbl}
      WHERE ${where}
      GROUP BY 1, 2
      `
    );

    const LEGEND_PALETTE = [
      '#06B6D4', '#A855F7', '#F59E0B', '#10B981', '#EC4899',
      '#3B82F6', '#F97316', '#14B8A6', '#EAB308', '#8B5CF6',
      '#EF4444', '#84CC16',
    ];
    const MAX_LEGEND_SERIES = 10;

    const statsByAppRun = new Map();
    const appOrder = [];
    const seenApps = new Set();
    for (const r of statRows) {
      const rid = String(r.run_id);
      const appName = String(r.app_name || 'Default App');
      if (!seenApps.has(appName)) {
        seenApps.add(appName);
        appOrder.push(appName);
      }
      statsByAppRun.set(`${appName}||${rid}`, {
        totalSamples: toNum(r.total_samples, 0),
        minMs: toNum(r.min_ms, 0),
        avgMs: toNum(r.avg_ms, 0),
        p50Ms: toNum(r.p50_ms, 0),
        p90Ms: toNum(r.p90_ms, 0),
        p95Ms: toNum(r.p95_ms, 0),
        p99Ms: toNum(r.p99_ms, 0),
        p995Ms: toNum(r.p995_ms, 0),
        maxMs: toNum(r.max_ms, 0),
        minEpoch: toNum(r.min_epoch, 0),
        maxEpoch: toNum(r.max_epoch, 0),
      });
    }

    const buildLegendFromMap = (totals) => {
      if (!seriesExpr) return { seriesList: [], nameToKey: new Map() };
      if (legendBy === 'status') {
        const seriesList = [
          { key: 'pass', label: 'Pass', color: '#06B6D4' },
          { key: 'fail', label: 'Fail', color: '#EF4444' },
        ];
        const nameToKey = new Map([
          ['Pass', 'pass'],
          ['Fail', 'fail'],
        ]);
        return { seriesList, nameToKey };
      }
      if (!totals || totals.size === 0) return { seriesList: [], nameToKey: new Map() };
      const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
      const top = sorted.slice(0, MAX_LEGEND_SERIES);
      const rest = sorted.slice(MAX_LEGEND_SERIES);
      const seriesList = top.map(([label], idx) => ({
        key: `s${idx}`,
        label,
        color: LEGEND_PALETTE[idx % LEGEND_PALETTE.length],
      }));
      const nameToKey = new Map();
      top.forEach(([label], idx) => nameToKey.set(label, `s${idx}`));
      if (rest.length > 0) {
        seriesList.push({
          key: 's_other',
          label: `Other (${rest.length})`,
          color: '#64748B',
        });
        rest.forEach(([label]) => nameToKey.set(label, 's_other'));
      }
      return { seriesList, nameToKey };
    };

    if (granularity === 'raw') {
      const outlierCap = Math.max(100, Math.floor(maxPoints * 0.35));
      const seriesExprT = seriesExpr
        ? seriesExpr
            .replace(/app_name/g, 't.app_name')
            .replace(/thread_group/g, 't.thread_group')
            .replace(/label/g, 't.label')
            .replace(/success/g, 't.success')
        : null;

      // Outlier-preserving deterministic time-stratified raw sample query
      const rawRows = await queryAll(
        conn,
        `
        WITH run_starts AS (
          SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1
        ),
        app_thresholds AS (
          SELECT
            CAST(run_id AS VARCHAR) AS run_id,
            ${cardAppExpr} AS app_name,
            COUNT(*) AS grp_total,
            QUANTILE_CONT(GREATEST(elapsed, 0), 0.99) AS p99_thr
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1, 2
        ),
        base AS (
          SELECT
            CAST(t.run_id AS VARCHAR) AS run_id,
            ${cardAppExpr.replace(/app_name/g, 't.app_name')} AS app_name,
            ${seriesExprT ? `${seriesExprT} AS series_name,` : "'' AS series_name,"}
            ROUND(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0), 1) AS elapsed_sec,
            CAST(FLOOR(epoch(t.timestamp)) AS BIGINT) AS epoch_sec,
            ROUND(GREATEST(t.elapsed, 0), 1) AS rt_ms,
            CASE WHEN ${isPassExpr.replace(/success/g, 't.success')} THEN 1 ELSE 0 END AS is_ok,
            ${txExpr.replace(/label/g, 't.label')} AS tx_name,
            ath.grp_total,
            CASE
              WHEN NOT (${isPassExpr.replace(/success/g, 't.success')}) OR GREATEST(t.elapsed, 0) >= ath.p99_thr THEN 1
              ELSE 0
            END AS is_priority
          FROM ${tbl} t
          JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
          JOIN app_thresholds ath
            ON CAST(t.run_id AS VARCHAR) = ath.run_id
           AND ${cardAppExpr.replace(/app_name/g, 't.app_name')} = ath.app_name
          WHERE ${whereT}
        ),
        ranked AS (
          SELECT
            *,
            ROW_NUMBER() OVER (PARTITION BY run_id, app_name, is_priority ORDER BY elapsed_sec, rt_ms DESC) AS rn,
            COUNT(*) OVER (PARTITION BY run_id, app_name, is_priority) AS part_cnt
          FROM base
        )
        SELECT
          run_id,
          app_name,
          series_name,
          elapsed_sec,
          epoch_sec,
          rt_ms,
          is_ok,
          tx_name
        FROM ranked
        WHERE grp_total <= ${maxPoints}
           OR (
             is_priority = 1
             AND (
               part_cnt <= ${outlierCap}
               OR ((rn - 1) % CAST(GREATEST(1, CEIL(part_cnt * 1.0 / ${outlierCap})) AS BIGINT)) = 0
             )
           )
           OR (
             is_priority = 0
             AND (
               part_cnt <= ${maxPoints - outlierCap}
               OR ((rn - 1) % CAST(GREATEST(1, CEIL(part_cnt * 1.0 / ${maxPoints - outlierCap})) AS BIGINT)) = 0
             )
           )
        ORDER BY run_id, app_name, elapsed_sec
        `
      );

      const rawByAppRun = new Map();
      const seriesTotalsByApp = new Map();
      for (const r of rawRows) {
        const rid = String(r.run_id);
        const appName = String(r.app_name || 'Default App');
        const key = `${appName}||${rid}`;
        if (!rawByAppRun.has(key)) rawByAppRun.set(key, []);
        const sName = seriesExpr ? String(r.series_name || 'Unknown') : null;
        rawByAppRun.get(key).push({
          xSecs: toNum(r.elapsed_sec, 0),
          epochSec: toNum(r.epoch_sec, 0),
          rtMs: toNum(r.rt_ms, 0),
          ok: toNum(r.is_ok, 1) === 1,
          tx: String(r.tx_name || ''),
          seriesName: sName,
        });
        if (sName) {
          if (!seriesTotalsByApp.has(appName)) seriesTotalsByApp.set(appName, new Map());
          const m = seriesTotalsByApp.get(appName);
          m.set(sName, (m.get(sName) || 0) + 1);
        }
      }

      const apps = appOrder.map((appName) => {
        const { seriesList, nameToKey } = buildLegendFromMap(seriesTotalsByApp.get(appName));
        const curStat = statsByAppRun.get(`${appName}||${rawRunId}`) || {
          totalSamples: 0, minMs: 0, avgMs: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0, p995Ms: 0, maxMs: 0,
        };
        const mapRaw = (list, defaultSeriesKey) =>
          (list || []).slice(0, maxPoints).map((pt) => ({
            xSecs: pt.xSecs,
            label: xMode === 'clock' ? fmtClock(pt.epochSec, true) : fmtElapsed(pt.xSecs),
            rtMs: pt.rtMs,
            ok: pt.ok,
            tx: pt.tx,
            seriesKey: pt.seriesName ? nameToKey.get(pt.seriesName) || 's_other' : defaultSeriesKey,
          }));

        const curRawPoints = mapRaw(rawByAppRun.get(`${appName}||${rawRunId}`), 'current');
        const baselines = baselineEntries
          .map((be, bIdx) => {
            const bStat = statsByAppRun.get(`${appName}||${be.rawId}`);
            if (!bStat || bStat.totalSamples === 0) return null;
            const bRawPoints = mapRaw(rawByAppRun.get(`${appName}||${be.rawId}`), `base_${bIdx}`);
            return {
              runId: be.runId,
              label: be.label,
              totalSamples: bStat.totalSamples,
              sampled: bStat.totalSamples > bRawPoints.length,
              minMs: bStat.minMs,
              avgMs: bStat.avgMs,
              p50Ms: bStat.p50Ms,
              p90Ms: bStat.p90Ms,
              p95Ms: bStat.p95Ms,
              p99Ms: bStat.p99Ms,
              p995Ms: bStat.p995Ms,
              maxMs: bStat.maxMs,
              points: [],
              rawPoints: bRawPoints,
            };
          })
          .filter(Boolean);

        return {
          appName,
          totalSamples: curStat.totalSamples,
          sampled: curStat.totalSamples > curRawPoints.length,
          minMs: curStat.minMs,
          avgMs: curStat.avgMs,
          p50Ms: curStat.p50Ms,
          p90Ms: curStat.p90Ms,
          p95Ms: curStat.p95Ms,
          p99Ms: curStat.p99Ms,
          p995Ms: curStat.p995Ms,
          maxMs: curStat.maxMs,
          legendSeries: seriesList,
          points: [],
          rawPoints: curRawPoints,
          baselines,
        };
      });

      return res.json({
        ok: true,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        granularity: 'raw',
        bucketSecs,
        maxPoints,
        xMode,
        legendBy,
        apps,
      });
    }

    // Aggregated path: bucketed P50 / P90 / P95 / P99 / Avg / Max
    const rtBucketExpr =
      xMode === 'clock'
        ? `CAST(FLOOR(epoch(t.timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT)`
        : `CAST(FLOOR(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0) / ${bucketSecs}) AS BIGINT)`;
    const [bucketRows, seriesBucketRows] = await Promise.all([
      queryAll(
        conn,
        `
        WITH run_starts AS (
          SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1
        )
        SELECT
          CAST(t.run_id AS VARCHAR) AS run_id,
          ${cardAppExpr.replace(/app_name/g, 't.app_name')} AS app_name,
          ${rtBucketExpr} AS bucket_key,
          COUNT(*) AS tx_count,
          SUM(CASE WHEN ${isPassExpr.replace(/success/g, 't.success')} THEN 0 ELSE 1 END) AS err_count,
          ROUND(AVG(GREATEST(t.elapsed, 0)), 1) AS avg_ms,
          ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.50), 1) AS p50_ms,
          ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.90), 1) AS p90_ms,
          ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.95), 1) AS p95_ms,
          ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.99), 1) AS p99_ms,
          ROUND(MAX(GREATEST(t.elapsed, 0)), 1) AS max_ms
        FROM ${tbl} t
        JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
        WHERE ${whereT}
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3
        `
      ),
      seriesExpr
        ? queryAll(
            conn,
            `
            WITH run_starts AS (
              SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
              FROM ${tbl}
              WHERE ${where}
              GROUP BY 1
            )
            SELECT
              CAST(t.run_id AS VARCHAR) AS run_id,
              ${cardAppExpr.replace(/app_name/g, 't.app_name')} AS app_name,
              ${seriesExpr.replace(/app_name/g, 't.app_name').replace(/thread_group/g, 't.thread_group').replace(/label/g, 't.label').replace(/success/g, 't.success')} AS series_name,
              ${rtBucketExpr} AS bucket_key,
              COUNT(*) AS tx_count,
              ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.95), 1) AS p95_ms
            FROM ${tbl} t
            JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
            WHERE ${whereT}
            GROUP BY 1, 2, 3, 4
            ORDER BY 1, 2, 4
            `
          )
        : Promise.resolve([]),
    ]);

    const bucketsByAppRun = new Map();
    for (const r of bucketRows) {
      const key = `${String(r.app_name || 'Default App')}||${String(r.run_id)}`;
      if (!bucketsByAppRun.has(key)) bucketsByAppRun.set(key, []);
      const bKey = toNum(r.bucket_key, 0);
      bucketsByAppRun.get(key).push({
        elapsedIdx: xMode === 'clock' ? 0 : bKey,
        clockEpoch: xMode === 'clock' ? bKey : 0,
        count: toNum(r.tx_count, 0),
        errorCount: toNum(r.err_count, 0),
        avgMs: toNum(r.avg_ms, 0),
        p50Ms: toNum(r.p50_ms, 0),
        p90Ms: toNum(r.p90_ms, 0),
        p95Ms: toNum(r.p95_ms, 0),
        p99Ms: toNum(r.p99_ms, 0),
        maxMs: toNum(r.max_ms, 0),
      });
    }

    const seriesTotalsByApp = new Map();
    const seriesByAppRunBucket = new Map();
    for (const r of seriesBucketRows) {
      const appName = String(r.app_name || 'Default App');
      const rid = String(r.run_id);
      const sName = String(r.series_name || 'Unknown');
      const bKey = toNum(r.bucket_key, 0);
      if (!seriesTotalsByApp.has(appName)) seriesTotalsByApp.set(appName, new Map());
      const tm = seriesTotalsByApp.get(appName);
      tm.set(sName, (tm.get(sName) || 0) + toNum(r.tx_count, 0));
      const mapKey = `${appName}||${rid}||${bKey}`;
      if (!seriesByAppRunBucket.has(mapKey)) seriesByAppRunBucket.set(mapKey, []);
      seriesByAppRunBucket.get(mapKey).push({ seriesName: sName, p95Ms: toNum(r.p95_ms, 0) });
    }

    const buildAlignedAggPoints = (appName, rid, rawList, allKeys, seriesList, nameToKey) => {
      const isClock = xMode === 'clock';
      const byKey = new Map();
      for (const b of rawList) {
        const k = isClock ? b.clockEpoch : b.elapsedIdx;
        byKey.set(k, b);
      }
      const keysToUse = allKeys && allKeys.length > 0 ? allKeys : [...byKey.keys()].sort((a, b) => a - b);
      return keysToUse.map((k, idx) => {
        const found = byKey.get(k);
        const elapsedSecs = isClock ? idx * bucketSecs : k * bucketSecs;
        const pt = {
          bucketIdx: isClock ? idx : k,
          elapsedSecs,
          label: isClock ? fmtClock(k, bucketSecs < 60) : fmtElapsed(elapsedSecs),
          count: found ? found.count : 0,
          errorCount: found ? found.errorCount : 0,
          avgMs: found ? found.avgMs : null,
          p50Ms: found ? found.p50Ms : null,
          p90Ms: found ? found.p90Ms : null,
          p95Ms: found ? found.p95Ms : null,
          p99Ms: found ? found.p99Ms : null,
          maxMs: found ? found.maxMs : null,
        };
        if (seriesList.length > 0) {
          const bd = {};
          const items = seriesByAppRunBucket.get(`${appName}||${rid}||${k}`) || [];
          for (const it of items) {
            const sk = nameToKey.get(it.seriesName) || 's_other';
            if (bd[sk] === undefined || it.p95Ms > bd[sk]) bd[sk] = it.p95Ms;
          }
          pt.breakdownP95 = bd;
        }
        return pt;
      });
    };

    const apps = appOrder.map((appName) => {
      const { seriesList, nameToKey } = buildLegendFromMap(seriesTotalsByApp.get(appName));
      const curStat = statsByAppRun.get(`${appName}||${rawRunId}`) || {
        totalSamples: 0, minMs: 0, avgMs: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0, p995Ms: 0, maxMs: 0,
      };

      let sharedElapsedKeys = null;
      if (xMode === 'elapsed') {
        let maxIdx = 0;
        for (const rid of allRawIds) {
          const list = bucketsByAppRun.get(`${appName}||${rid}`) || [];
          for (const b of list) {
            if (b.elapsedIdx > maxIdx) maxIdx = b.elapsedIdx;
          }
        }
        sharedElapsedKeys = [];
        for (let i = 0; i <= maxIdx; i++) sharedElapsedKeys.push(i);
      }

      const curPoints = buildAlignedAggPoints(
        appName,
        rawRunId,
        bucketsByAppRun.get(`${appName}||${rawRunId}`) || [],
        xMode === 'elapsed' ? sharedElapsedKeys : null,
        seriesList,
        nameToKey
      );

      const baselines = baselineEntries
        .map((be) => {
          const bStat = statsByAppRun.get(`${appName}||${be.rawId}`);
          if (!bStat || bStat.totalSamples === 0) return null;
          const bPoints = buildAlignedAggPoints(
            appName,
            be.rawId,
            bucketsByAppRun.get(`${appName}||${be.rawId}`) || [],
            xMode === 'elapsed' ? sharedElapsedKeys : null,
            seriesList,
            nameToKey
          );
          return {
            runId: be.runId,
            label: be.label,
            totalSamples: bStat.totalSamples,
            sampled: false,
            minMs: bStat.minMs,
            avgMs: bStat.avgMs,
            p50Ms: bStat.p50Ms,
            p90Ms: bStat.p90Ms,
            p95Ms: bStat.p95Ms,
            p99Ms: bStat.p99Ms,
            p995Ms: bStat.p995Ms,
            maxMs: bStat.maxMs,
            points: bPoints,
            rawPoints: [],
          };
        })
        .filter(Boolean);

      return {
        appName,
        totalSamples: curStat.totalSamples,
        sampled: false,
        minMs: curStat.minMs,
        avgMs: curStat.avgMs,
        p50Ms: curStat.p50Ms,
        p90Ms: curStat.p90Ms,
        p95Ms: curStat.p95Ms,
        p99Ms: curStat.p99Ms,
        p995Ms: curStat.p995Ms,
        maxMs: curStat.maxMs,
        legendSeries: seriesList,
        points: curPoints,
        rawPoints: [],
        baselines,
      };
    });

    return res.json({
      ok: true,
      runId: fullCurrentId,
      baselineRunIds: baselineEntries.map((b) => b.runId),
      granularity: 'aggregated',
      bucketSecs,
      maxPoints,
      xMode,
      legendBy,
      apps,
    });
  } catch (err) {
    console.error('[dashboard-api] RT Over Time query failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'RT Over Time query failed.' });
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
});

// ============================================================
// ADMIN ADVANCED DIAGNOSTICS (latency-breakdown | scalability | percentiles | errors-over-time)
// ============================================================
app.get('/api/runs/:runId/diagnostics/:kind', requireAdmin, async (req, res) => {
  const { dbPath, excludedLabels, includedLabels, timezone } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }

  const kind = String(req.params.kind || '').trim().toLowerCase();
  if (
    ![
      'latency-breakdown',
      'scalability',
      'percentiles',
      'errors-over-time',
      'top-bottlenecks',
      'network-payload',
    ].includes(kind)
  ) {
    return res.status(400).json({ ok: false, error: `Unsupported diagnostic chart kind: ${kind}` });
  }

  const fullCurrentId = String(req.params.runId || '');
  const rawRunId = fullCurrentId.replace(/^vault-[a-z0-9_]+-/i, '');
  const parsedBucket = Math.round(Number(req.query.bucketSecs));
  const bucketSecs = Number.isFinite(parsedBucket) ? Math.min(3600, Math.max(1, parsedBucket)) : 60;
  const xMode = String(req.query.xMode || 'elapsed').toLowerCase() === 'clock' ? 'clock' : 'elapsed';
  const viewMode = String(req.query.viewMode || 'over-time').toLowerCase() === 'by-transaction' ? 'by-transaction' : 'over-time';
  const xAxisMode = String(req.query.xAxisMode || 'vus').toLowerCase() === 'time' ? 'time' : 'vus';
  const rawRankBy = String(req.query.rankBy || 'time-impact').toLowerCase();
  const rankBy = rawRankBy === 'p95' || rawRankBy === 'errors' ? rawRankBy : 'time-impact';
  const topN = Math.min(30, Math.max(5, Math.round(Number(req.query.topN) || 15)));

  const rawBaselineIds = parseListParam(req.query.baselineIds ?? req.query.baselines);
  const seenBaseRaw = new Set([rawRunId]);
  const baselineEntries = [];
  for (const fullId of rawBaselineIds) {
    const cleanRaw = String(fullId).replace(/^vault-[a-z0-9_]+-/i, '');
    if (!cleanRaw || seenBaseRaw.has(cleanRaw)) continue;
    seenBaseRaw.add(cleanRaw);
    baselineEntries.push({ runId: String(fullId), rawId: cleanRaw, label: `#${cleanRaw}` });
    if (baselineEntries.length >= 4) break;
  }

  const appValues = parseListParam(req.query.apps ?? req.query.app);
  const appMode = req.query.appMode === 'exclude' ? 'exclude' : 'include';
  const scenValues = parseListParam(req.query.scenarios ?? req.query.scenario);
  const scenMode = req.query.scenarioMode === 'exclude' ? 'exclude' : 'include';
  const epValues = parseListParam(req.query.endpoints ?? req.query.endpoint);
  const epMode = req.query.endpointMode === 'exclude' ? 'exclude' : 'include';

  const fmtElapsed = (secs) => {
    const s = Math.max(0, Math.floor(Number(secs) || 0));
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return hh > 0
      ? `+${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
      : `+${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  };
  const fmtClock = (epochSec) =>
    bucketSecs < 60 ? formatHms(Number(epochSec) * 1000, timezone) : formatHm(Number(epochSec), timezone);

  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const conn = await instance.connect();
  try {
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const tbl = tbls.includes('performance_history')
      ? 'performance_history'
      : tbls.find((t) => t.startsWith('performance_history_'));
    if (!tbl) {
      return res.json({ ok: true, kind, runId: fullCurrentId, baselineRunIds: [], apps: [] });
    }

    const allRawIds = [rawRunId, ...baselineEntries.map((b) => b.rawId)];
    const runIdListSql = allRawIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const appExpr = "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'Default App')";
    const scenExpr = "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')";
    const txExpr = "COALESCE(NULLIF(TRIM(CAST(label AS VARCHAR)), ''), 'Unknown Transaction')";

    let where = `CAST(run_id AS VARCHAR) IN (${runIdListSql}) AND timestamp IS NOT NULL AND elapsed IS NOT NULL`;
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

    const whereT = where
      .replace(/\brun_id\b/g, 't.run_id')
      .replace(/\btimestamp\b/g, 't.timestamp')
      .replace(/\belapsed\b/g, 't.elapsed')
      .replace(/\blabel\b/g, 't.label')
      .replace(/\bapp_name\b/g, 't.app_name')
      .replace(/\bthread_group\b/g, 't.thread_group');

    // ---------------------------------------------------------
    // 1. LATENCY BREAKDOWN (Connect vs Server TTFB vs Download)
    // ---------------------------------------------------------
    if (kind === 'latency-breakdown') {
      const connExpr = 'LEAST(GREATEST(COALESCE(Connect, 0), 0), GREATEST(elapsed, 0))';
      const latCapExpr = 'GREATEST(LEAST(COALESCE(Latency, 0), GREATEST(elapsed, 0)), LEAST(GREATEST(COALESCE(Connect, 0), 0), GREATEST(elapsed, 0)))';
      const ttfbExpr = `GREATEST(${latCapExpr} - ${connExpr}, 0)`;
      const dlExpr = `GREATEST(GREATEST(elapsed, 0) - ${latCapExpr}, 0)`;

      const connExprT = connExpr.replace(/\bConnect\b/g, 't.Connect').replace(/\belapsed\b/g, 't.elapsed');
      const ttfbExprT = ttfbExpr.replace(/\bConnect\b/g, 't.Connect').replace(/\bLatency\b/g, 't.Latency').replace(/\belapsed\b/g, 't.elapsed');
      const dlExprT = dlExpr.replace(/\bConnect\b/g, 't.Connect').replace(/\bLatency\b/g, 't.Latency').replace(/\belapsed\b/g, 't.elapsed');

      const [sumRows, detailRows] = await Promise.all([
        queryAll(
          conn,
          `
          SELECT
            CAST(run_id AS VARCHAR) AS run_id,
            ${appExpr} AS app_name,
            COUNT(*) AS total_samples,
            ROUND(AVG(GREATEST(elapsed, 0)), 1) AS avg_total,
            ROUND(AVG(${connExpr}), 1) AS avg_connect,
            ROUND(AVG(${ttfbExpr}), 1) AS avg_ttfb,
            ROUND(AVG(${dlExpr}), 1) AS avg_download
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1, 2
          ORDER BY 1, 3 DESC
          `
        ),
        viewMode === 'by-transaction'
          ? queryAll(
              conn,
              `
              SELECT
                CAST(run_id AS VARCHAR) AS run_id,
                ${appExpr} AS app_name,
                ${txExpr} AS tx_name,
                COUNT(*) AS tx_count,
                ROUND(AVG(GREATEST(elapsed, 0)), 1) AS avg_total,
                ROUND(AVG(${connExpr}), 1) AS avg_connect,
                ROUND(AVG(${ttfbExpr}), 1) AS avg_ttfb,
                ROUND(AVG(${dlExpr}), 1) AS avg_download
              FROM ${tbl}
              WHERE ${where}
              GROUP BY 1, 2, 3
              ORDER BY 1, 2, 5 DESC
              `
            )
          : queryAll(
              conn,
              `
              WITH run_starts AS (
                SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
                FROM ${tbl}
                WHERE ${where}
                GROUP BY 1
              )
              SELECT
                CAST(t.run_id AS VARCHAR) AS run_id,
                ${appExpr.replace(/app_name/g, 't.app_name')} AS app_name,
                ${
                  xMode === 'clock'
                    ? `CAST(FLOOR(epoch(t.timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT)`
                    : `CAST(FLOOR(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0) / ${bucketSecs}) AS BIGINT)`
                } AS bucket_key,
                COUNT(*) AS tx_count,
                ROUND(AVG(${connExprT}), 1) AS connect_ms,
                ROUND(AVG(${ttfbExprT}), 1) AS ttfb_ms,
                ROUND(AVG(${dlExprT}), 1) AS download_ms,
                ROUND(AVG(GREATEST(t.elapsed, 0)), 1) AS total_ms
              FROM ${tbl} t
              JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
              WHERE ${whereT}
              GROUP BY 1, 2, 3
              ORDER BY 1, 2, 3
              `
            ),
      ]);

      const sumByAppRun = new Map();
      const appOrder = [];
      const seenApps = new Set();
      for (const s of sumRows) {
        const appName = String(s.app_name || 'Default App');
        if (!seenApps.has(appName)) {
          seenApps.add(appName);
          appOrder.push(appName);
        }
        sumByAppRun.set(`${appName}||${String(s.run_id)}`, s);
      }

      const detailsByAppRun = new Map();
      for (const r of detailRows) {
        const key = `${String(r.app_name || 'Default App')}||${String(r.run_id)}`;
        if (!detailsByAppRun.has(key)) detailsByAppRun.set(key, []);
        detailsByAppRun.get(key).push(r);
      }

      const mapBreakdownPts = (rawList) =>
        viewMode === 'by-transaction'
          ? (rawList || []).slice(0, topN).map((r) => ({
              label: String(r.tx_name || 'Unknown'),
              count: toNum(r.tx_count, 0),
              connectMs: toNum(r.avg_connect, 0),
              ttfbMs: toNum(r.avg_ttfb, 0),
              downloadMs: toNum(r.avg_download, 0),
              totalMs: toNum(r.avg_total, 0),
            }))
          : (rawList || []).map((r) => ({
              label:
                xMode === 'clock'
                  ? fmtClock(toNum(r.bucket_key, 0))
                  : fmtElapsed(toNum(r.bucket_key, 0) * bucketSecs),
              count: toNum(r.tx_count, 0),
              connectMs: toNum(r.connect_ms, 0),
              ttfbMs: toNum(r.ttfb_ms, 0),
              downloadMs: toNum(r.download_ms, 0),
              totalMs: toNum(r.total_ms, 0),
            }));

      const apps = appOrder.map((appName) => {
        const s = sumByAppRun.get(`${appName}||${rawRunId}`);
        const avgTotal = Math.max(0.1, s ? toNum(s.avg_total, 0) : 0);
        const avgConnect = s ? toNum(s.avg_connect, 0) : 0;
        const avgTtfb = s ? toNum(s.avg_ttfb, 0) : 0;
        const avgDownload = s ? toNum(s.avg_download, 0) : 0;

        const baselines = baselineEntries
          .map((be) => {
            const bs = sumByAppRun.get(`${appName}||${be.rawId}`);
            if (!bs) return null;
            const bTotal = Math.max(0.1, toNum(bs.avg_total, 0));
            const bConn = toNum(bs.avg_connect, 0);
            const bTtfb = toNum(bs.avg_ttfb, 0);
            const bDl = toNum(bs.avg_download, 0);
            return {
              runId: be.runId,
              label: be.label,
              totalSamples: toNum(bs.total_samples, 0),
              avgTotalMs: toNum(bs.avg_total, 0),
              avgConnectMs: bConn,
              avgTtfbMs: bTtfb,
              avgDownloadMs: bDl,
              connectPct: Number(((bConn / bTotal) * 100).toFixed(1)),
              ttfbPct: Number(((bTtfb / bTotal) * 100).toFixed(1)),
              downloadPct: Number(((bDl / bTotal) * 100).toFixed(1)),
              points: mapBreakdownPts(detailsByAppRun.get(`${appName}||${be.rawId}`)),
            };
          })
          .filter(Boolean);

        return {
          appName,
          totalSamples: s ? toNum(s.total_samples, 0) : 0,
          avgTotalMs: s ? toNum(s.avg_total, 0) : 0,
          avgConnectMs: avgConnect,
          avgTtfbMs: avgTtfb,
          avgDownloadMs: avgDownload,
          connectPct: Number(((avgConnect / avgTotal) * 100).toFixed(1)),
          ttfbPct: Number(((avgTtfb / avgTotal) * 100).toFixed(1)),
          downloadPct: Number(((avgDownload / avgTotal) * 100).toFixed(1)),
          points: mapBreakdownPts(detailsByAppRun.get(`${appName}||${rawRunId}`)),
          baselines,
        };
      });

      return res.json({
        ok: true,
        kind,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        viewMode,
        bucketSecs,
        xMode,
        apps,
      });
    }

    // ---------------------------------------------------------
    // 2. SCALABILITY (Knee of the Curve: Active VUs vs TPS & P95)
    // ---------------------------------------------------------
    if (kind === 'scalability') {
      const rows = await queryAll(
        conn,
        `
        WITH run_starts AS (
          SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1
        )
        SELECT
          CAST(t.run_id AS VARCHAR) AS run_id,
          ${appExpr.replace(/app_name/g, 't.app_name')} AS app_name,
          CAST(FLOOR(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0) / ${bucketSecs}) AS BIGINT) AS elapsed_idx,
          COUNT(*) AS tx_count,
          GREATEST(
            ROUND(AVG(COALESCE(t.allThreads, 0)), 0),
            COUNT(DISTINCT CONCAT(COALESCE(CAST(t.thread_group AS VARCHAR), ''), '|', COALESCE(CAST(t.threadName AS VARCHAR), '')))
          ) AS active_vus,
          ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.95), 1) AS p95_ms,
          ROUND(QUANTILE_CONT(GREATEST(t.elapsed, 0), 0.50), 1) AS p50_ms,
          SUM(CASE WHEN ${isPassExpr.replace(/success/g, 't.success')} THEN 0 ELSE 1 END) AS err_count
        FROM ${tbl} t
        JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
        WHERE ${whereT}
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3
        `
      );

      const byAppRun = new Map();
      const appOrder = [];
      const seenApps = new Set();
      for (const r of rows) {
        const appName = String(r.app_name || 'Default App');
        const rid = String(r.run_id);
        if (!seenApps.has(appName)) {
          seenApps.add(appName);
          appOrder.push(appName);
        }
        const key = `${appName}||${rid}`;
        if (!byAppRun.has(key)) byAppRun.set(key, []);
        const count = toNum(r.tx_count, 0);
        const errs = toNum(r.err_count, 0);
        byAppRun.get(key).push({
          elapsedIdx: toNum(r.elapsed_idx, 0),
          label: fmtElapsed(toNum(r.elapsed_idx, 0) * bucketSecs),
          activeVus: toNum(r.active_vus, 0),
          tps: Number((count / bucketSecs).toFixed(2)),
          p95Ms: toNum(r.p95_ms, 0),
          p50Ms: toNum(r.p50_ms, 0),
          errRatePct: count > 0 ? Number(((errs / count) * 100).toFixed(2)) : 0,
          count,
        });
      }

      const aggregateByVuLevel = (sliceList) => {
        if (xAxisMode === 'time') return sliceList;
        const maxVu = sliceList.reduce((m, x) => Math.max(m, x.activeVus), 0);
        const vuStep = maxVu > 500 ? 50 : maxVu > 200 ? 20 : maxVu > 80 ? 10 : maxVu > 25 ? 5 : 1;
        const grouped = new Map();
        for (const s of sliceList) {
          const vuBin = Math.max(1, Math.round(s.activeVus / vuStep) * vuStep);
          if (!grouped.has(vuBin)) {
            grouped.set(vuBin, { vuBin, tpsSum: 0, p95Sum: 0, p50Sum: 0, errSum: 0, n: 0, count: 0 });
          }
          const g = grouped.get(vuBin);
          g.tpsSum += s.tps;
          g.p95Sum += s.p95Ms;
          g.p50Sum += s.p50Ms;
          g.errSum += s.errRatePct;
          g.n += 1;
          g.count += s.count;
        }
        return [...grouped.values()]
          .sort((a, b) => a.vuBin - b.vuBin)
          .map((g) => ({
            label: `${g.vuBin} VUs`,
            activeVus: g.vuBin,
            tps: Number((g.tpsSum / g.n).toFixed(2)),
            p95Ms: Number((g.p95Sum / g.n).toFixed(1)),
            p50Ms: Number((g.p50Sum / g.n).toFixed(1)),
            errRatePct: Number((g.errSum / g.n).toFixed(2)),
            count: g.count,
          }));
      };

      const apps = appOrder.map((appName) => {
        const curSlices = byAppRun.get(`${appName}||${rawRunId}`) || [];
        const curPts = aggregateByVuLevel(curSlices);
        const peakVus = curSlices.reduce((m, x) => Math.max(m, x.activeVus), 0);
        const peakTps = curSlices.reduce((m, x) => Math.max(m, x.tps), 0);
        const peakP95 = curSlices.reduce((m, x) => Math.max(m, x.p95Ms), 0);
        const totalSamples = curSlices.reduce((acc, x) => acc + x.count, 0);

        const baselines = baselineEntries
          .map((be) => {
            const bSlices = byAppRun.get(`${appName}||${be.rawId}`) || [];
            if (bSlices.length === 0) return null;
            return {
              runId: be.runId,
              label: be.label,
              peakVus: bSlices.reduce((m, x) => Math.max(m, x.activeVus), 0),
              peakTps: bSlices.reduce((m, x) => Math.max(m, x.tps), 0),
              peakP95Ms: bSlices.reduce((m, x) => Math.max(m, x.p95Ms), 0),
              points: aggregateByVuLevel(bSlices),
            };
          })
          .filter(Boolean);

        return {
          appName,
          totalSamples,
          peakVus,
          peakTps,
          peakP95Ms: peakP95,
          points: curPts,
          baselines,
        };
      });

      return res.json({
        ok: true,
        kind,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        bucketSecs,
        xAxisMode,
        apps,
      });
    }

    // ---------------------------------------------------------
    // 3. PERCENTILE PROFILE / TAIL-LATENCY CURVE (P10 -> P99.9)
    // ---------------------------------------------------------
    if (kind === 'percentiles') {
      const rows = await queryAll(
        conn,
        `
        SELECT
          CAST(run_id AS VARCHAR) AS run_id,
          ${appExpr} AS app_name,
          COUNT(*) AS total_samples,
          ROUND(MIN(GREATEST(elapsed, 0)), 1) AS min_ms,
          ROUND(AVG(GREATEST(elapsed, 0)), 1) AS avg_ms,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.10), 1) AS p10,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.25), 1) AS p25,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.50), 1) AS p50,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.75), 1) AS p75,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.90), 1) AS p90,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.95), 1) AS p95,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.98), 1) AS p98,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.99), 1) AS p99,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.995), 1) AS p995,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.999), 1) AS p999,
          ROUND(MAX(GREATEST(elapsed, 0)), 1) AS max_ms
        FROM ${tbl}
        WHERE ${where}
        GROUP BY 1, 2
        `
      );

      const PCT_KEYS = [
        { col: 'p10', label: 'P10' },
        { col: 'p25', label: 'P25' },
        { col: 'p50', label: 'P50' },
        { col: 'p75', label: 'P75' },
        { col: 'p90', label: 'P90' },
        { col: 'p95', label: 'P95' },
        { col: 'p98', label: 'P98' },
        { col: 'p99', label: 'P99' },
        { col: 'p995', label: 'P99.5' },
        { col: 'p999', label: 'P99.9' },
      ];

      const byAppRun = new Map();
      const appOrder = [];
      const seenApps = new Set();
      for (const r of rows) {
        const appName = String(r.app_name || 'Default App');
        if (!seenApps.has(appName)) {
          seenApps.add(appName);
          appOrder.push(appName);
        }
        byAppRun.set(`${appName}||${String(r.run_id)}`, r);
      }

      const apps = appOrder.map((appName) => {
        const cur = byAppRun.get(`${appName}||${rawRunId}`);
        const curP50 = cur ? toNum(cur.p50, 0) : 0;
        const curP99 = cur ? toNum(cur.p99, 0) : 0;
        const points = PCT_KEYS.map((pk) => ({
          pctLabel: pk.label,
          ms: cur ? toNum(cur[pk.col], 0) : 0,
        }));
        const baselines = baselineEntries
          .map((be) => {
            const b = byAppRun.get(`${appName}||${be.rawId}`);
            if (!b) return null;
            return {
              runId: be.runId,
              label: be.label,
              totalSamples: toNum(b.total_samples, 0),
              p50Ms: toNum(b.p50, 0),
              p95Ms: toNum(b.p95, 0),
              p99Ms: toNum(b.p99, 0),
              p999Ms: toNum(b.p999, 0),
              points: PCT_KEYS.map((pk) => ({
                pctLabel: pk.label,
                ms: toNum(b[pk.col], 0),
              })),
            };
          })
          .filter(Boolean);

        return {
          appName,
          totalSamples: cur ? toNum(cur.total_samples, 0) : 0,
          minMs: cur ? toNum(cur.min_ms, 0) : 0,
          avgMs: cur ? toNum(cur.avg_ms, 0) : 0,
          p50Ms: curP50,
          p95Ms: cur ? toNum(cur.p95, 0) : 0,
          p99Ms: curP99,
          p999Ms: cur ? toNum(cur.p999, 0) : 0,
          maxMs: cur ? toNum(cur.max_ms, 0) : 0,
          tailRatio: curP50 > 0 ? Number((curP99 / curP50).toFixed(2)) : 0,
          points,
          baselines,
        };
      });

      return res.json({
        ok: true,
        kind,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        apps,
      });
    }

    // ---------------------------------------------------------
    // 5. TOP BOTTLENECKS (Pareto / Time-Impact Ranking)
    // ---------------------------------------------------------
    if (kind === 'top-bottlenecks') {
      const rows = await queryAll(
        conn,
        `
        SELECT
          CAST(run_id AS VARCHAR) AS run_id,
          ${appExpr} AS app_name,
          ${txExpr} AS tx_name,
          COUNT(*) AS tx_count,
          SUM(CASE WHEN ${isPassExpr} THEN 0 ELSE 1 END) AS err_count,
          ROUND(AVG(GREATEST(elapsed, 0)), 1) AS avg_ms,
          ROUND(QUANTILE_CONT(GREATEST(elapsed, 0), 0.95), 1) AS p95_ms,
          ROUND(SUM(GREATEST(elapsed, 0)), 1) AS total_time_ms
        FROM ${tbl}
        WHERE ${where}
        GROUP BY 1, 2, 3
        `
      );

      const byAppRun = new Map();
      const appOrder = [];
      const seenApps = new Set();
      for (const r of rows) {
        const appName = String(r.app_name || 'Default App');
        const rid = String(r.run_id);
        if (!seenApps.has(appName)) {
          seenApps.add(appName);
          appOrder.push(appName);
        }
        const k = `${appName}||${rid}`;
        if (!byAppRun.has(k)) byAppRun.set(k, []);
        byAppRun.get(k).push({
          label: String(r.tx_name || 'Unknown'),
          count: toNum(r.tx_count, 0),
          errorCount: toNum(r.err_count, 0),
          avgMs: toNum(r.avg_ms, 0),
          p95Ms: toNum(r.p95_ms, 0),
          totalTimeMs: toNum(r.total_time_ms, 0),
        });
      }

      const buildRanked = (list) => {
        const totalSamples = list.reduce((a, x) => a + x.count, 0);
        const totalTimeMs = list.reduce((a, x) => a + x.totalTimeMs, 0);
        const sorted = [...list].sort((a, b) => {
          if (rankBy === 'p95') return b.p95Ms - a.p95Ms;
          if (rankBy === 'errors') return b.errorCount - a.errorCount || b.p95Ms - a.p95Ms;
          return b.totalTimeMs - a.totalTimeMs;
        });
        let cumMs = 0;
        const withShare = sorted.map((it) => {
          const sharePct = totalTimeMs > 0 ? Number(((it.totalTimeMs / totalTimeMs) * 100).toFixed(1)) : 0;
          cumMs += it.totalTimeMs;
          const cumSharePct = totalTimeMs > 0 ? Number(((cumMs / totalTimeMs) * 100).toFixed(1)) : 0;
          return {
            ...it,
            totalTimeSec: Number((it.totalTimeMs / 1000).toFixed(1)),
            timeSharePct: sharePct,
            cumSharePct,
          };
        });
        const topItems = withShare.slice(0, topN);
        const top3SharePct = withShare.slice(0, 3).reduce((a, x) => a + x.timeSharePct, 0);
        const top5SharePct = withShare.slice(0, 5).reduce((a, x) => a + x.timeSharePct, 0);
        return {
          totalSamples,
          totalTimeSec: Number((totalTimeMs / 1000).toFixed(1)),
          top3SharePct: Number(Math.min(100, top3SharePct).toFixed(1)),
          top5SharePct: Number(Math.min(100, top5SharePct).toFixed(1)),
          topEndpoint: topItems[0]?.label || '—',
          items: topItems,
        };
      };

      const apps = appOrder.map((appName) => {
        const cur = buildRanked(byAppRun.get(`${appName}||${rawRunId}`) || []);
        const baselines = baselineEntries
          .map((be) => {
            const list = byAppRun.get(`${appName}||${be.rawId}`) || [];
            if (list.length === 0) return null;
            const b = buildRanked(list);
            return { runId: be.runId, label: be.label, ...b };
          })
          .filter(Boolean);
        return { appName, ...cur, baselines };
      });

      return res.json({
        ok: true,
        kind,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        rankBy,
        topN,
        apps,
      });
    }

    // ---------------------------------------------------------
    // 6. NETWORK THROUGHPUT & PAYLOAD SIZE OVER TIME
    // ---------------------------------------------------------
    if (kind === 'network-payload') {
      const netBucketExpr =
        xMode === 'clock'
          ? `CAST(FLOOR(epoch(t.timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT)`
          : `CAST(FLOOR(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0) / ${bucketSecs}) AS BIGINT)`;
      const [sumRows, bucketRows] = await Promise.all([
        queryAll(
          conn,
          `
          SELECT
            CAST(run_id AS VARCHAR) AS run_id,
            ${appExpr} AS app_name,
            COUNT(*) AS total_samples,
            MIN(epoch(timestamp)) AS min_epoch,
            MAX(epoch(timestamp)) AS max_epoch,
            SUM(GREATEST(COALESCE(bytes, 0), 0)) AS sum_rx_bytes,
            SUM(GREATEST(COALESCE(sentBytes, 0), 0)) AS sum_tx_bytes
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1, 2
          `
        ),
        queryAll(
          conn,
          `
          WITH run_starts AS (
            SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
            FROM ${tbl}
            WHERE ${where}
            GROUP BY 1
          )
          SELECT
            CAST(t.run_id AS VARCHAR) AS run_id,
            ${appExpr.replace(/app_name/g, 't.app_name')} AS app_name,
            ${netBucketExpr} AS bucket_key,
            COUNT(*) AS tx_count,
            SUM(GREATEST(COALESCE(t.bytes, 0), 0)) AS rx_bytes,
            SUM(GREATEST(COALESCE(t.sentBytes, 0), 0)) AS tx_bytes
          FROM ${tbl} t
          JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
          WHERE ${whereT}
          GROUP BY 1, 2, 3
          ORDER BY 1, 2, 3
          `
        ),
      ]);

      const sumByAppRun = new Map();
      const appOrder = [];
      const seenApps = new Set();
      for (const s of sumRows) {
        const appName = String(s.app_name || 'Default App');
        if (!seenApps.has(appName)) {
          seenApps.add(appName);
          appOrder.push(appName);
        }
        sumByAppRun.set(`${appName}||${String(s.run_id)}`, s);
      }

      const bByAppRun = new Map();
      for (const r of bucketRows) {
        const k = `${String(r.app_name || 'Default App')}||${String(r.run_id)}`;
        if (!bByAppRun.has(k)) bByAppRun.set(k, []);
        const bKey = toNum(r.bucket_key, 0);
        bByAppRun.get(k).push({
          elapsedIdx: xMode === 'clock' ? 0 : bKey,
          clockEpoch: xMode === 'clock' ? bKey : 0,
          count: toNum(r.tx_count, 0),
          rxBytes: toNum(r.rx_bytes, 0),
          txBytes: toNum(r.tx_bytes, 0),
        });
      }

      const buildNetPts = (appName, rid, allKeys) => {
        const list = bByAppRun.get(`${appName}||${rid}`) || [];
        const isClock = xMode === 'clock';
        const byK = new Map();
        for (const x of list) byK.set(isClock ? x.clockEpoch : x.elapsedIdx, x);
        const keys = allKeys && allKeys.length > 0 ? allKeys : [...byK.keys()].sort((a, b) => a - b);
        let peakRxKbSec = 0;
        const points = keys.map((k, idx) => {
          const f = byK.get(k);
          const count = f ? f.count : 0;
          const rxBytes = f ? f.rxBytes : 0;
          const txBytes = f ? f.txBytes : 0;
          const rxKbPerSec = Number((rxBytes / 1024 / bucketSecs).toFixed(2));
          const txKbPerSec = Number((txBytes / 1024 / bucketSecs).toFixed(2));
          if (rxKbPerSec > peakRxKbSec) peakRxKbSec = rxKbPerSec;
          return {
            label: isClock ? fmtClock(k) : fmtElapsed((isClock ? idx : k) * bucketSecs),
            count,
            rxKbPerSec,
            txKbPerSec,
            rxMbPerSec: Number((rxBytes / 1048576 / bucketSecs).toFixed(3)),
            txMbPerSec: Number((txBytes / 1048576 / bucketSecs).toFixed(3)),
            avgRxKbPerTx: count > 0 ? Number((rxBytes / 1024 / count).toFixed(2)) : 0,
            avgTxKbPerTx: count > 0 ? Number((txBytes / 1024 / count).toFixed(2)) : 0,
          };
        });
        return { points, peakRxKbSec };
      };

      const apps = appOrder.map((appName) => {
        let sharedElapsedKeys = null;
        if (xMode === 'elapsed') {
          let maxIdx = 0;
          for (const rid of allRawIds) {
            for (const b of bByAppRun.get(`${appName}||${rid}`) || []) {
              if (b.elapsedIdx > maxIdx) maxIdx = b.elapsedIdx;
            }
          }
          sharedElapsedKeys = [];
          for (let i = 0; i <= maxIdx; i++) sharedElapsedKeys.push(i);
        }

        const buildSummary = (rid) => {
          const s = sumByAppRun.get(`${appName}||${rid}`);
          const totalSamples = s ? toNum(s.total_samples, 0) : 0;
          const dur = s ? Math.max(bucketSecs, Math.round(toNum(s.max_epoch, 0) - toNum(s.min_epoch, 0))) : bucketSecs;
          const rxBytes = s ? toNum(s.sum_rx_bytes, 0) : 0;
          const txBytes = s ? toNum(s.sum_tx_bytes, 0) : 0;
          const built = buildNetPts(appName, rid, xMode === 'elapsed' ? sharedElapsedKeys : null);
          return {
            totalSamples,
            totalRxMb: Number((rxBytes / 1048576).toFixed(2)),
            totalTxMb: Number((txBytes / 1048576).toFixed(2)),
            avgRxKbPerSec: Number((rxBytes / 1024 / dur).toFixed(1)),
            peakRxKbPerSec: built.peakRxKbSec,
            avgRxKbPerTx: totalSamples > 0 ? Number((rxBytes / 1024 / totalSamples).toFixed(2)) : 0,
            avgTxKbPerTx: totalSamples > 0 ? Number((txBytes / 1024 / totalSamples).toFixed(2)) : 0,
            points: built.points,
          };
        };

        const cur = buildSummary(rawRunId);
        const baselines = baselineEntries
          .map((be) => {
            if (!sumByAppRun.has(`${appName}||${be.rawId}`)) return null;
            return { runId: be.runId, label: be.label, ...buildSummary(be.rawId) };
          })
          .filter(Boolean);

        return { appName, ...cur, baselines };
      });

      return res.json({
        ok: true,
        kind,
        runId: fullCurrentId,
        baselineRunIds: baselineEntries.map((b) => b.runId),
        bucketSecs,
        xMode,
        apps,
      });
    }

    // ---------------------------------------------------------
    // 4. ERRORS & HTTP STATUS OVER TIME
    // ---------------------------------------------------------
    const statusExprT = "COALESCE(CAST(TRY_CAST(t.responseCode AS BIGINT) AS VARCHAR), NULLIF(TRIM(CAST(t.responseCode AS VARCHAR)), ''), 'ERR')";
    const errBucketExpr =
      xMode === 'clock'
        ? `CAST(FLOOR(epoch(t.timestamp) / ${bucketSecs}) * ${bucketSecs} AS BIGINT)`
        : `CAST(FLOOR(GREATEST(epoch(t.timestamp) - rs.start_epoch, 0) / ${bucketSecs}) AS BIGINT)`;
    const [totRows, errStatusRows] = await Promise.all([
      queryAll(
        conn,
        `
        WITH run_starts AS (
          SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1
        )
        SELECT
          CAST(t.run_id AS VARCHAR) AS run_id,
          ${appExpr.replace(/app_name/g, 't.app_name')} AS app_name,
          ${errBucketExpr} AS bucket_key,
          COUNT(*) AS total_count,
          SUM(CASE WHEN ${isPassExpr.replace(/success/g, 't.success')} THEN 0 ELSE 1 END) AS err_count
        FROM ${tbl} t
        JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
        WHERE ${whereT}
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3
        `
      ),
      queryAll(
        conn,
        `
        WITH run_starts AS (
          SELECT CAST(run_id AS VARCHAR) AS run_id, MIN(epoch(timestamp)) AS start_epoch
          FROM ${tbl}
          WHERE ${where}
          GROUP BY 1
        )
        SELECT
          CAST(t.run_id AS VARCHAR) AS run_id,
          ${appExpr.replace(/app_name/g, 't.app_name')} AS app_name,
          ${errBucketExpr} AS bucket_key,
          ${statusExprT} AS status_code,
          COUNT(*) AS err_count
        FROM ${tbl} t
        JOIN run_starts rs ON CAST(t.run_id AS VARCHAR) = rs.run_id
        WHERE ${whereT} AND NOT (${isPassExpr.replace(/success/g, 't.success')})
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 2, 3
        `
      ),
    ]);

    const ERR_PALETTE = ['#EF4444', '#F59E0B', '#EC4899', '#A855F7', '#F97316', '#3B82F6', '#14B8A6', '#64748B'];
    const totByAppRun = new Map();
    const appOrder = [];
    const seenApps = new Set();
    for (const r of totRows) {
      const appName = String(r.app_name || 'Default App');
      const rid = String(r.run_id);
      if (!seenApps.has(appName)) {
        seenApps.add(appName);
        appOrder.push(appName);
      }
      const key = `${appName}||${rid}`;
      if (!totByAppRun.has(key)) totByAppRun.set(key, []);
      const bKey = toNum(r.bucket_key, 0);
      totByAppRun.get(key).push({
        elapsedIdx: xMode === 'clock' ? 0 : bKey,
        clockEpoch: xMode === 'clock' ? bKey : 0,
        totalCount: toNum(r.total_count, 0),
        errCount: toNum(r.err_count, 0),
      });
    }

    const statusTotalsByApp = new Map();
    const statusByAppRunBucket = new Map();
    for (const r of errStatusRows) {
      const appName = String(r.app_name || 'Default App');
      const rid = String(r.run_id);
      const code = String(r.status_code || 'ERR');
      const cnt = toNum(r.err_count, 0);
      const bKey = toNum(r.bucket_key, 0);
      if (!statusTotalsByApp.has(appName)) statusTotalsByApp.set(appName, new Map());
      const tm = statusTotalsByApp.get(appName);
      tm.set(code, (tm.get(code) || 0) + cnt);
      const mk = `${appName}||${rid}||${bKey}`;
      if (!statusByAppRunBucket.has(mk)) statusByAppRunBucket.set(mk, {});
      statusByAppRunBucket.get(mk)[code] = (statusByAppRunBucket.get(mk)[code] || 0) + cnt;
    }

    const apps = appOrder.map((appName) => {
      const stMap = statusTotalsByApp.get(appName) || new Map();
      const sortedCodes = [...stMap.entries()].sort((a, b) => b[1] - a[1]);
      const statusSeries = sortedCodes.slice(0, 8).map(([code], idx) => ({
        key: `http_${code}`,
        code,
        label: `HTTP ${code}`,
        color: ERR_PALETTE[idx % ERR_PALETTE.length],
      }));

      const buildErrPts = (rid, allKeys) => {
        const rawList = totByAppRun.get(`${appName}||${rid}`) || [];
        const isClock = xMode === 'clock';
        const byK = new Map();
        for (const x of rawList) byK.set(isClock ? x.clockEpoch : x.elapsedIdx, x);
        const keys = allKeys && allKeys.length > 0 ? allKeys : [...byK.keys()].sort((a, b) => a - b);
        return keys.map((k, idx) => {
          const found = byK.get(k);
          const totalCount = found ? found.totalCount : 0;
          const errorCount = found ? found.errCount : 0;
          const errorRatePct = totalCount > 0 ? Number(((errorCount / totalCount) * 100).toFixed(2)) : 0;
          const stObj = statusByAppRunBucket.get(`${appName}||${rid}||${k}`) || {};
          const byStatus = {};
          for (const ss of statusSeries) {
            byStatus[ss.key] = stObj[ss.code] || 0;
          }
          return {
            label: isClock ? fmtClock(k) : fmtElapsed((isClock ? idx : k) * bucketSecs),
            totalCount,
            errorCount,
            errorRatePct,
            byStatus,
          };
        });
      };

      let sharedElapsedKeys = null;
      if (xMode === 'elapsed') {
        let maxIdx = 0;
        for (const rid of allRawIds) {
          for (const b of totByAppRun.get(`${appName}||${rid}`) || []) {
            if (b.elapsedIdx > maxIdx) maxIdx = b.elapsedIdx;
          }
        }
        sharedElapsedKeys = [];
        for (let i = 0; i <= maxIdx; i++) sharedElapsedKeys.push(i);
      }

      const curPts = buildErrPts(rawRunId, xMode === 'elapsed' ? sharedElapsedKeys : null);
      const curTotal = curPts.reduce((a, p) => a + p.totalCount, 0);
      const curErrs = curPts.reduce((a, p) => a + p.errorCount, 0);
      const peakErrRate = curPts.reduce((m, p) => Math.max(m, p.errorRatePct), 0);

      const baselines = baselineEntries
        .map((be) => {
          const bPts = buildErrPts(be.rawId, xMode === 'elapsed' ? sharedElapsedKeys : null);
          const bTotal = bPts.reduce((a, p) => a + p.totalCount, 0);
          if (bTotal === 0) return null;
          const bErrs = bPts.reduce((a, p) => a + p.errorCount, 0);
          return {
            runId: be.runId,
            label: be.label,
            totalSamples: bTotal,
            totalErrors: bErrs,
            errorRatePct: Number(((bErrs / bTotal) * 100).toFixed(2)),
            points: bPts,
          };
        })
        .filter(Boolean);

      return {
        appName,
        totalSamples: curTotal,
        totalErrors: curErrs,
        errorRatePct: curTotal > 0 ? Number(((curErrs / curTotal) * 100).toFixed(2)) : 0,
        peakErrRatePct: peakErrRate,
        topStatusCode: sortedCodes[0]?.[0] || 'None',
        statusSeries,
        points: curPts,
        baselines,
      };
    });

    return res.json({
      ok: true,
      kind,
      runId: fullCurrentId,
      baselineRunIds: baselineEntries.map((b) => b.runId),
      bucketSecs,
      xMode,
      apps,
    });
  } catch (err) {
    console.error(`[dashboard-api] Diagnostic (${kind}) query failed:`, err.message);
    return res.status(500).json({ ok: false, error: err?.message || `Diagnostic (${kind}) query failed.` });
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
});

// ============================================================
// SAVED CUSTOM CHARTS & OBSERVATIONS (DuckDB diagnostic_charts)
// ============================================================

async function ensureDiagnosticChartsTables(conn) {
  await conn.run(`
    CREATE TABLE IF NOT EXISTS diagnostic_charts (
      chart_id VARCHAR PRIMARY KEY,
      run_id VARCHAR NOT NULL,
      chart_type VARCHAR NOT NULL DEFAULT 'histogram',
      title VARCHAR NOT NULL,
      scope_label VARCHAR,
      config_json VARCHAR NOT NULL,
      data_json VARCHAR NOT NULL,
      observation_json VARCHAR,
      sort_order INTEGER DEFAULT 0,
      created_by VARCHAR,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await conn.run(`
    CREATE TABLE IF NOT EXISTS diagnostic_charts_settings (
      run_id VARCHAR PRIMARY KEY,
      show_in_report BOOLEAN DEFAULT TRUE,
      updated_by VARCHAR,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await conn.run(`
    CREATE TABLE IF NOT EXISTS chart_studio_templates (
      template_id VARCHAR PRIMARY KEY,
      name VARCHAR NOT NULL,
      config_json VARCHAR NOT NULL,
      created_by VARCHAR,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function stripAiReasoningBlocks(raw) {
  let text = String(raw || '')
    .replace(/<(?:think|thinking|reasoning)>[\s\S]*?<\/(?:think|thinking|reasoning)>/gi, '')
    .trim();
  const reasoningRe =
    /\b(I'm|I’m|I will|I'll|I’ll|I've|I’ve|I need to|I should|I see that|I can|I'd|I’d|Let me|Now,\s*let's|Now,\s*let’s|let's get that final|let’s get that final|Planning for|Drafting|Deciding on|Formatting|Creating a|Thinking)\b/i;
  const hrSections = text.split(/\r?\n\s*---+\s*\r?\n/);
  if (hrSections.length > 1) {
    while (hrSections.length > 1 && reasoningRe.test(hrSections[0])) {
      hrSections.shift();
    }
    text = hrSections.join('\n\n').trim();
  }
  const paraBlocks = text.split(/\r?\n\s*\r?\n/);
  if (paraBlocks.length > 1) {
    let lastReasoningIdx = -1;
    for (let i = 0; i < paraBlocks.length - 1; i++) {
      if (reasoningRe.test(paraBlocks[i])) {
        lastReasoningIdx = i;
      }
    }
    if (lastReasoningIdx >= 0) {
      text = paraBlocks.slice(lastReasoningIdx + 1).join('\n\n').trim();
    }
  }
  return text;
}

function parseObservationLines(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const out = [];
  let buf = [];
  const flush = () => {
    if (buf.length === 0) return;
    const joined = buf.join(' ').trim();
    buf = [];
    if (joined && !/^(here('s| is)|below is|observations?:?)$/i.test(joined)) {
      out.push(joined);
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (/^([-*•]|\d+[.)])\s+/.test(line)) {
      flush();
      const bullet = line.replace(/^([-*•]|\d+[.)])\s+/, '').trim();
      if (bullet) out.push(`- ${bullet}`);
    } else {
      buf.push(line);
    }
  }
  flush();
  return out;
}

app.get('/api/diagnostic-charts', async (req, res) => {
  const runId = String(req.query.runId || '').trim();
  if (!runId) return res.json({ ok: true, showInReport: false, charts: [] });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ ok: true, showInReport: false, charts: [] });
  }
  const isAdminSession = Boolean(getSession(req));
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    if (!tbls.includes('diagnostic_charts')) {
      return res.json({ ok: true, showInReport: false, charts: [] });
    }
    const ridEsc = runId.replace(/'/g, "''");
    let showInReport = true;
    if (tbls.includes('diagnostic_charts_settings')) {
      const sRows = await queryAll(
        conn,
        `SELECT show_in_report FROM diagnostic_charts_settings WHERE run_id = '${ridEsc}' LIMIT 1`
      );
      if (sRows.length > 0) {
        showInReport = Boolean(sRows[0].show_in_report);
      }
    }
    const rows = await queryAll(
      conn,
      `SELECT chart_id, run_id, chart_type, title, scope_label, config_json, data_json, observation_json, created_by, created_at, updated_at
       FROM diagnostic_charts
       WHERE run_id = '${ridEsc}'
       ORDER BY sort_order ASC, created_at ASC`
    );
    if (rows.length === 0) {
      return res.json({ ok: true, showInReport: false, charts: [] });
    }
    if (!isAdminSession && !showInReport) {
      return res.json({ ok: true, showInReport: false, charts: [] });
    }
    const charts = rows.map((r) => ({
      chartId: String(r.chart_id),
      runId: String(r.run_id),
      chartType: String(r.chart_type || 'histogram'),
      title: String(r.title || 'Custom Chart'),
      scopeLabel: String(r.scope_label || 'All Applications'),
      config: JSON.parse(String(r.config_json || '{}')),
      data: JSON.parse(String(r.data_json || '{}')),
      observation: r.observation_json ? JSON.parse(String(r.observation_json)) : null,
      createdBy: String(r.created_by || 'admin'),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
    return res.json({ ok: true, showInReport, charts });
  } catch (err) {
    console.error('[dashboard-api] Read diagnostic_charts failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to read custom charts.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.put('/api/diagnostic-charts/visibility', requireAdmin, async (req, res) => {
  const runId = String(req.body?.runId || '').trim();
  const showInReport = Boolean(req.body?.showInReport);
  if (!runId) return res.status(400).json({ ok: false, error: 'Missing runId.' });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const ridEsc = runId.replace(/'/g, "''");
    const userEsc = String(req.adminUser || 'admin').replace(/'/g, "''");
    await conn.run(`DELETE FROM diagnostic_charts_settings WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO diagnostic_charts_settings (run_id, show_in_report, updated_by, updated_at)
      VALUES ('${ridEsc}', ${showInReport ? 'TRUE' : 'FALSE'}, '${userEsc}', CURRENT_TIMESTAMP)
    `);
    await conn.run('CHECKPOINT;');
    return res.json({ ok: true, runId, showInReport });
  } catch (err) {
    console.error('[dashboard-api] Update custom charts visibility failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to update visibility.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.post('/api/diagnostic-charts', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const runId = String(body.runId || '').trim();
  const title = String(body.title || '').trim() || 'Custom Response Time Histogram';
  const chartType = String(body.chartType || 'histogram').trim();
  const scopeLabel = String(body.scopeLabel || 'All Applications').trim();
  const config = body.config || {};
  const data = body.data || null;
  const observation = body.observation || null;

  if (!runId || !data) {
    return res.status(400).json({ ok: false, error: 'Missing runId or chart data.' });
  }
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  const chartId = `dc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const updatedAt = new Date().toISOString();
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const esc = (v) => String(v ?? '').replace(/'/g, "''");
    const countRows = await queryAll(
      conn,
      `SELECT COALESCE(MAX(sort_order), -1) AS max_ord FROM diagnostic_charts WHERE run_id = '${esc(runId)}'`
    );
    const nextOrder = toNum(countRows[0]?.max_ord, -1) + 1;
    const obsSql = observation ? `'${esc(JSON.stringify(observation))}'` : 'NULL';
    await conn.run(`
      INSERT INTO diagnostic_charts
        (chart_id, run_id, chart_type, title, scope_label, config_json, data_json, observation_json, sort_order, created_by, created_at, updated_at)
      VALUES
        ('${esc(chartId)}', '${esc(runId)}', '${esc(chartType)}', '${esc(title)}', '${esc(scopeLabel)}',
         '${esc(JSON.stringify(config))}', '${esc(JSON.stringify(data))}', ${obsSql}, ${nextOrder},
         '${esc(req.adminUser || 'admin')}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `);
    // Default show_in_report = TRUE once a chart is saved to Custom Charts (if not explicitly set yet)
    const existingSet = await queryAll(
      conn,
      `SELECT show_in_report FROM diagnostic_charts_settings WHERE run_id = '${esc(runId)}' LIMIT 1`
    );
    let showInReport = true;
    if (existingSet.length === 0) {
      await conn.run(`
        INSERT INTO diagnostic_charts_settings (run_id, show_in_report, updated_by, updated_at)
        VALUES ('${esc(runId)}', TRUE, '${esc(req.adminUser || 'admin')}', CURRENT_TIMESTAMP)
      `);
    } else {
      showInReport = Boolean(existingSet[0].show_in_report);
    }
    await conn.run('CHECKPOINT;');
    return res.json({
      ok: true,
      showInReport,
      chart: {
        chartId,
        runId,
        chartType,
        title,
        scopeLabel,
        config,
        data,
        observation,
        createdBy: req.adminUser || 'admin',
        createdAt: updatedAt,
        updatedAt,
      },
    });
  } catch (err) {
    console.error('[dashboard-api] Save diagnostic chart failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to save custom chart.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.delete('/api/diagnostic-charts/:chartId', requireAdmin, async (req, res) => {
  const chartId = String(req.params.chartId || '').trim();
  if (!chartId) return res.status(400).json({ ok: false, error: 'Missing chartId.' });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const cidEsc = chartId.replace(/'/g, "''");
    await conn.run(`DELETE FROM diagnostic_charts WHERE chart_id = '${cidEsc}'`);
    await conn.run('CHECKPOINT;');
    return res.json({ ok: true, deletedChartId: chartId });
  } catch (err) {
    console.error('[dashboard-api] Delete diagnostic chart failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to delete custom chart.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.put('/api/diagnostic-charts/reorder', requireAdmin, async (req, res) => {
  const runId = String(req.body?.runId || '').trim();
  const chartIds = Array.isArray(req.body?.chartIds)
    ? req.body.chartIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  if (!runId || chartIds.length === 0) {
    return res.status(400).json({ ok: false, error: 'Missing runId or chartIds.' });
  }
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const esc = (v) => String(v ?? '').replace(/'/g, "''");
    for (let i = 0; i < chartIds.length; i++) {
      await conn.run(`
        UPDATE diagnostic_charts
        SET sort_order = ${i}, updated_at = CURRENT_TIMESTAMP
        WHERE chart_id = '${esc(chartIds[i])}' AND run_id = '${esc(runId)}'
      `);
    }
    await conn.run('CHECKPOINT;');
    return res.json({ ok: true, runId, chartIds });
  } catch (err) {
    console.error('[dashboard-api] Reorder diagnostic charts failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to reorder charts.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.put('/api/diagnostic-charts/:chartId', requireAdmin, async (req, res) => {
  const chartId = String(req.params.chartId || '').trim();
  if (!chartId) return res.status(400).json({ ok: false, error: 'Missing chartId.' });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  const body = req.body || {};
  const sets = [];
  const esc = (v) => String(v ?? '').replace(/'/g, "''");
  if (typeof body.title === 'string' && body.title.trim()) {
    sets.push(`title = '${esc(body.title.trim())}'`);
  }
  if (typeof body.scopeLabel === 'string') {
    sets.push(`scope_label = '${esc(body.scopeLabel.trim())}'`);
  }
  if (body.config !== undefined) {
    sets.push(`config_json = '${esc(JSON.stringify(body.config))}'`);
  }
  if (body.data !== undefined) {
    sets.push(`data_json = '${esc(JSON.stringify(body.data))}'`);
  }
  if (sets.length === 0) {
    return res.status(400).json({ ok: false, error: 'No fields to update.' });
  }
  sets.push('updated_at = CURRENT_TIMESTAMP');

  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    await conn.run(`UPDATE diagnostic_charts SET ${sets.join(', ')} WHERE chart_id = '${esc(chartId)}'`);
    await conn.run('CHECKPOINT;');
    const rows = await queryAll(
      conn,
      `SELECT chart_id, run_id, chart_type, title, scope_label, config_json, data_json, observation_json, created_by, created_at, updated_at
       FROM diagnostic_charts WHERE chart_id = '${esc(chartId)}' LIMIT 1`
    );
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: 'Chart not found.' });
    }
    const r = rows[0];
    return res.json({
      ok: true,
      chart: {
        chartId: String(r.chart_id),
        runId: String(r.run_id),
        chartType: String(r.chart_type || 'histogram'),
        title: String(r.title || 'Custom Chart'),
        scopeLabel: String(r.scope_label || 'All Applications'),
        config: JSON.parse(String(r.config_json || '{}')),
        data: JSON.parse(String(r.data_json || '{}')),
        observation: r.observation_json ? JSON.parse(String(r.observation_json)) : null,
        createdBy: String(r.created_by || 'admin'),
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      },
    });
  } catch (err) {
    console.error('[dashboard-api] Update diagnostic chart failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to update chart.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.get('/api/chart-studio/templates', requireAdmin, async (_req, res) => {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ ok: true, templates: [] });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    if (!tbls.includes('chart_studio_templates')) {
      return res.json({ ok: true, templates: [] });
    }
    const rows = await queryAll(
      conn,
      'SELECT template_id, name, config_json, created_by, created_at FROM chart_studio_templates ORDER BY created_at DESC'
    );
    return res.json({
      ok: true,
      templates: rows.map((r) => ({
        templateId: String(r.template_id),
        name: String(r.name || 'Untitled Template'),
        config: JSON.parse(String(r.config_json || '{}')),
        createdBy: String(r.created_by || 'admin'),
        createdAt: toIso(r.created_at),
      })),
    });
  } catch (err) {
    console.error('[dashboard-api] Read chart_studio_templates failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to read templates.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.post('/api/chart-studio/templates', requireAdmin, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const config = req.body?.config;
  if (!name || !config || typeof config !== 'object') {
    return res.status(400).json({ ok: false, error: 'Missing template name or config.' });
  }
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  const templateId = `tpl_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const esc = (v) => String(v ?? '').replace(/'/g, "''");
    await conn.run(`
      INSERT INTO chart_studio_templates (template_id, name, config_json, created_by, created_at)
      VALUES ('${esc(templateId)}', '${esc(name)}', '${esc(JSON.stringify(config))}', '${esc(req.adminUser || 'admin')}', CURRENT_TIMESTAMP)
    `);
    await conn.run('CHECKPOINT;');
    return res.json({
      ok: true,
      template: {
        templateId,
        name,
        config,
        createdBy: String(req.adminUser || 'admin'),
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[dashboard-api] Save chart_studio_template failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to save template.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.delete('/api/chart-studio/templates/:templateId', requireAdmin, async (req, res) => {
  const templateId = String(req.params.templateId || '').trim();
  if (!templateId) return res.status(400).json({ ok: false, error: 'Missing templateId.' });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const esc = (v) => String(v ?? '').replace(/'/g, "''");
    await conn.run(`DELETE FROM chart_studio_templates WHERE template_id = '${esc(templateId)}'`);
    await conn.run('CHECKPOINT;');
    return res.json({ ok: true, deletedTemplateId: templateId });
  } catch (err) {
    console.error('[dashboard-api] Delete chart_studio_template failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to delete template.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.put('/api/diagnostic-charts/:chartId/observation', requireAdmin, async (req, res) => {
  const chartId = String(req.params.chartId || '').trim();
  const paragraphs = Array.isArray(req.body?.paragraphs)
    ? req.body.paragraphs.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  if (!chartId) return res.status(400).json({ ok: false, error: 'Missing chartId.' });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  const updatedAt = new Date().toISOString();
  const observation =
    paragraphs.length > 0
      ? {
          provider: 'Manual',
          model: 'Admin Edited',
          paragraphs,
          updatedBy: req.adminUser || 'admin',
          updatedAt,
        }
      : null;

  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const esc = (v) => String(v ?? '').replace(/'/g, "''");
    const obsSql = observation ? `'${esc(JSON.stringify(observation))}'` : 'NULL';
    await conn.run(`
      UPDATE diagnostic_charts
      SET observation_json = ${obsSql}, updated_at = CURRENT_TIMESTAMP
      WHERE chart_id = '${esc(chartId)}'
    `);
    await conn.run('CHECKPOINT;');
    return res.json({ ok: true, chartId, observation });
  } catch (err) {
    console.error('[dashboard-api] Save chart observation failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to save observation.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.post('/api/diagnostic-charts/:chartId/observation/ai', requireAdmin, async (req, res) => {
  const chartId = String(req.params.chartId || '').trim();
  if (!chartId) return res.status(400).json({ ok: false, error: 'Missing chartId.' });
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }

  let instance = null;
  let conn = null;
  try {
    const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
    const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
    const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
    const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};

    const aiConfig = resolveActiveAiConfig(cfg);
    const activeProvider = aiConfig.active;
    const aiModel = activeProvider.modelId;
    const apiKey = resolveProviderApiKey(activeProvider.id, sec);
    const urlCheck = validateOutboundAiUrl(activeProvider.url);
    if (!urlCheck.ok) {
      return res.json({ ok: false, reason: urlCheck.reason });
    }

    if (activeProvider.authType !== 'none' && !apiKey) {
      return res.json({
        ok: false,
        reason: `Active AI provider is ${activeProvider.name}, but no API key/token is configured in Settings.`,
      });
    }

    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    await ensureDiagnosticChartsTables(conn);
    const esc = (v) => String(v ?? '').replace(/'/g, "''");
    const rows = await queryAll(
      conn,
      `SELECT chart_type, title, scope_label, config_json, data_json FROM diagnostic_charts WHERE chart_id = '${esc(chartId)}' LIMIT 1`
    );
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, reason: 'Saved chart not found.' });
    }
    const row = rows[0];
    const savedChartType = String(row.chart_type || 'histogram');
    const chartTitle = String(row.title || 'Custom Diagnostic Chart');
    const scopeLabel = String(row.scope_label || 'All Applications');
    const data = JSON.parse(String(row.data_json || '{}'));
    const customNotes = String(req.body?.customNotes || '').trim();
    const existingParas = Array.isArray(req.body?.existingParagraphs)
      ? req.body.existingParagraphs.map((p) => String(p || '').trim()).filter(Boolean)
      : [];

    let prompt = '';
    if (savedChartType === 'chart-studio') {
      const rawRows = Array.isArray(data.rawRows) ? data.rawRows : [];
      const seriesLabels = Array.isArray(data.series) ? data.series.map((s) => s.label).join(', ') : 'All';
      const sampleLines = rawRows.slice(0, 40).map((r) => JSON.stringify(r)).join('\n');
      prompt = [
        'You are a Principal Performance Engineer writing a concise diagnostic observation directly beneath a custom performance chart in a performance test report.',
        'STRICT RULES:',
        '- Use ONLY exact figures provided in the data below. Never invent numbers, percentages, or root causes.',
        '- Use plain natural British English. Bold key numbers, transaction/scenario names, and test IDs with **...**.',
        '- Do NOT include any preamble, reasoning, or headings like "Observations:".',
        '- Output 1 short opening sentence summarising the main pattern followed by 2 to 3 concise bullet points starting with "- " highlighting key outliers, trends, or run-to-run differences.',
        '',
        `Chart Title: ${chartTitle}`,
        `Chart Spec: ${scopeLabel} | Layout: ${data.layout || 'chart'} (${data.mode || 'bar'}) | Series: ${seriesLabels}`,
        '',
        `Data Sample (${rawRows.length} rows total, showing up to 40):`,
        sampleLines || '(No rows)',
      ].join('\n');
    } else if (
      [
        'latency-breakdown',
        'scalability',
        'percentiles',
        'errors-over-time',
        'top-bottlenecks',
        'network-payload',
      ].includes(savedChartType)
    ) {
      const apps = Array.isArray(data.apps) ? data.apps : [];
      const compactSummaries = apps.map((a) => {
        const { points, baselines, ...rest } = a;
        const baseSnap = Array.isArray(baselines)
          ? baselines.map(({ points: _bp, ...bRest }) => bRest)
          : [];
        const samplePts = Array.isArray(points) ? points.slice(0, 20) : [];
        return JSON.stringify({ ...rest, baselines: baseSnap, samplePoints: samplePts });
      });
      prompt = [
        `You are a Principal Performance Engineer writing a concise diagnostic observation directly beneath a ${savedChartType.replace(/-/g, ' ')} chart in a performance test report.`,
        'STRICT RULES:',
        '- Use ONLY exact figures provided in the data below. Never invent numbers, percentages, or root causes.',
        '- Use plain natural British English. Bold key numbers, latency components, status codes, and test IDs with **...**.',
        '- Do NOT include any preamble, reasoning, or headings like "Observations:".',
        '- Output 1 short opening sentence summarising the primary finding followed by 2 to 3 concise bullet points starting with "- ".',
        '',
        `Chart Title: ${chartTitle}`,
        `Scope: ${scopeLabel} | Chart Type: ${savedChartType}`,
        '',
        compactSummaries.join('\n'),
      ].join('\n');
    } else if (savedChartType === 'rt-over-time') {
      const apps = Array.isArray(data.apps) ? data.apps : [];
      const granularity = data.granularity === 'raw' ? 'Raw Samples (Scatter)' : `Aggregated (${data.bucketSecs || 60}s buckets)`;
      const appSummaries = apps.map((a) => {
        const pts = Array.isArray(a.points) ? a.points : [];
        const validPts = pts.filter((p) => p.p95Ms !== null && p.p95Ms !== undefined);
        const peakBucket = [...validPts].sort((x, y) => (y.p95Ms || 0) - (x.p95Ms || 0))[0];
        const baseLines = (a.baselines || []).map((b) => {
          const dP95 = b.p95Ms > 0 ? (((a.p95Ms - b.p95Ms) / b.p95Ms) * 100).toFixed(1) : 'N/A';
          return `  - Baseline ${b.label}: ${b.totalSamples.toLocaleString()} tx, P50 ${Math.round(b.p50Ms)} ms, P95 ${Math.round(b.p95Ms)} ms, Max ${Math.round(b.maxMs)} ms (Current vs ${b.label}: ${Number(dP95) > 0 ? '+' : ''}${dP95}%)`;
        });
        return [
          `Application: ${a.appName} | Samples: ${a.totalSamples.toLocaleString()} | Avg: ${Math.round(a.avgMs)} ms | P50: ${Math.round(a.p50Ms)} ms | P90: ${Math.round(a.p90Ms)} ms | P95: ${Math.round(a.p95Ms)} ms | P99: ${Math.round(a.p99Ms)} ms | Max: ${Math.round(a.maxMs)} ms${peakBucket ? ` | Peak P95 bucket: ${Math.round(peakBucket.p95Ms)} ms at ${peakBucket.label}` : ''}`,
          ...(baseLines.length > 0 ? ['Baseline Comparisons:', ...baseLines] : ['Baseline Comparisons: None (single run)']),
        ].join('\n');
      });

      prompt = [
        'You are a Principal Performance Engineer writing a concise diagnostic observation directly beneath a Response Time Over Time chart in a performance test report.',
        'STRICT RULES:',
        '- Use ONLY exact figures provided in the data below. Never invent numbers, percentages, or root causes.',
        '- Use plain natural British English. Bold key numbers, latencies, timestamps, and test IDs with **...**.',
        '- Do NOT include any preamble, reasoning, or headings like "Observations:".',
        '- Output 1 short opening sentence summarising response time stability over the test duration followed by 2 to 3 concise bullet points starting with "- " covering P50 vs P95 spread, peak spikes/outliers, and baseline shift (if baselines exist).',
        '',
        `Chart Title: ${chartTitle}`,
        `Scope: ${scopeLabel} | Mode: ${granularity} | X-Axis: ${data.xMode || 'elapsed'}`,
        '',
        appSummaries.join('\n\n'),
      ].join('\n');
    } else if (savedChartType === 'throughput') {
      const apps = Array.isArray(data.apps) ? data.apps : [];
      const bucketSecs = Number(data.bucketSecs) || 60;
      const appSummaries = apps.map((a) => {
        const pts = Array.isArray(a.points) ? a.points : [];
        const peakPt = [...pts].sort((x, y) => (y.count || 0) - (x.count || 0))[0];
        const baseLines = (a.baselines || []).map((b) => {
          const dTps = b.avgTps > 0 ? (((a.avgTps - b.avgTps) / b.avgTps) * 100).toFixed(1) : 'N/A';
          return `  - Baseline ${b.label}: ${b.totalSamples.toLocaleString()} tx, Avg ${b.avgTps} TPS (${b.avgTpm} TPM), Peak ${b.peakTps} TPS (${b.peakTpm} TPM) (Current vs ${b.label}: ${Number(dTps) > 0 ? '+' : ''}${dTps}%)`;
        });
        return [
          `Application: ${a.appName} | Total: ${a.totalSamples.toLocaleString()} tx | Duration: ${a.durationSecs}s | Avg: ${a.avgTps} TPS (${a.avgTpm} TPM) | Peak: ${a.peakTps} TPS (${a.peakTpm} TPM)${peakPt ? ` at ${peakPt.label} (${peakPt.count.toLocaleString()} tx/${bucketSecs}s)` : ''}`,
          ...(baseLines.length > 0 ? ['Baseline Comparisons:', ...baseLines] : ['Baseline Comparisons: None (single run)']),
        ].join('\n');
      });

      prompt = [
        'You are a Principal Performance Engineer writing a concise diagnostic observation directly beneath a Throughput Over Time chart in a performance test report.',
        'STRICT RULES:',
        '- Use ONLY exact figures provided in the data below. Never invent numbers, percentages, or root causes.',
        '- Use plain natural British English. Bold key numbers, TPS/TPM figures, and test IDs with **...**.',
        '- Do NOT include any preamble, reasoning, or headings like "Observations:".',
        '- Output 1 short opening sentence summarising overall throughput stability followed by 2 to 3 concise bullet points starting with "- " covering peak throughput, sustained rate, and baseline differences (if baselines exist).',
        '',
        `Chart Title: ${chartTitle}`,
        `Scope: ${scopeLabel} | Bucket: ${bucketSecs}s | X-Axis: ${data.xMode || 'elapsed'}`,
        '',
        appSummaries.join('\n\n'),
      ].join('\n');
    } else {
      const apps = Array.isArray(data.apps) ? data.apps : [];
      const appSummaries = apps.map((a) => {
        const topBins = [...(a.bins || [])]
          .sort((x, y) => y.count - x.count)
          .slice(0, 3)
          .map((b) => `${b.label} ms: ${b.count.toLocaleString()} tx (${b.pct}%)`)
          .join('; ');
        const overflowBin = (a.bins || []).find((b) => b.isOverflow);
        const legendSeries = Array.isArray(a.legendSeries) ? a.legendSeries : [];
        let legendContribLine = '';
        if (legendSeries.length > 0 && overflowBin && overflowBin.breakdown) {
          const topTail = legendSeries
            .map((ls) => ({ label: ls.label, count: overflowBin.breakdown[ls.key] || 0 }))
            .filter((x) => x.count > 0)
            .sort((x, y) => y.count - x.count)
            .slice(0, 3)
            .map((x) => `${x.label} (${x.count.toLocaleString()} tx)`)
            .join(', ');
          if (topTail) {
            legendContribLine = `Top ${data.legendBy || 'series'} contributors in overflow tail (${overflowBin.label} ms): ${topTail}`;
          }
        }
        const baseLines = (a.baselines || []).map((b) => {
          const dP95 = b.p95Ms > 0 ? (((a.p95Ms - b.p95Ms) / b.p95Ms) * 100).toFixed(1) : 'N/A';
          const bTop = [...(b.bins || [])].sort((x, y) => y.count - x.count)[0];
          return `  - Baseline ${b.label}: ${b.totalSamples.toLocaleString()} tx, P50 ${Math.round(b.p50Ms)} ms, P95 ${Math.round(b.p95Ms)} ms (Current vs ${b.label}: ${Number(dP95) > 0 ? '+' : ''}${dP95}%), peak bin ${bTop ? `${bTop.label} ms (${bTop.pct}%)` : 'N/A'}`;
        });
        return [
          `Application: ${a.appName} | Samples: ${a.totalSamples.toLocaleString()} | Min: ${Math.round(a.minMs)} ms | Avg: ${Math.round(a.avgMs)} ms | P50: ${Math.round(a.p50Ms)} ms | P90: ${Math.round(a.p90Ms)} ms | P95: ${Math.round(a.p95Ms)} ms | P99: ${Math.round(a.p99Ms)} ms | Max: ${Math.round(a.maxMs)} ms`,
          `Top Peak Bins (${data.binMs} ms width): ${topBins || 'N/A'}`,
          overflowBin ? `Overflow Tail (${overflowBin.label} ms): ${overflowBin.count.toLocaleString()} tx (${overflowBin.pct}%)` : 'Overflow Tail: 0 tx',
          ...(legendContribLine ? [legendContribLine] : []),
          ...(baseLines.length > 0 ? ['Baseline Comparisons:', ...baseLines] : ['Baseline Comparisons: None (single run)']),
        ].join('\n');
      });

      prompt = [
        'You are a Principal Performance Engineer writing a concise diagnostic observation directly beneath a Response Time Distribution Histogram in a performance test report.',
        'STRICT RULES:',
        '- Use ONLY exact figures provided in the data below. Never invent numbers, percentages, or root causes.',
        '- Use plain natural British English. Bold key numbers and bin ranges with **...**.',
        '- Do NOT include any preamble, reasoning, or headings like "Observations:".',
        '- Output 1 short opening sentence (distribution shape / modal peak) followed by 2 to 3 concise bullet points starting with "- " covering tail latency, outliers/overflow, and baseline shift (if baselines exist).',
        '',
        `Chart Title: ${chartTitle}`,
        `Scope: ${scopeLabel} | Bin Width: ${data.binMs || 250} ms`,
        '',
        appSummaries.join('\n\n'),
      ].join('\n');
    }

    if (customNotes) {
      if (existingParas.length > 0) {
        prompt += `\n\nCURRENT OBSERVATION TO REFINE:\n${existingParas.join('\n')}\n\nENGINEER REFINEMENT NOTES (MUST incorporate cleanly):\n${customNotes}`;
      } else {
        prompt += `\n\nADDITIONAL ENGINEER NOTES TO INCORPORATE:\n${customNotes}`;
      }
    }

    const aiResult = await invokeAiCompletion({
      provider: activeProvider,
      apiKey,
      prompt,
      temperature: 0.25,
      maxOutputTokens: 1024,
      timeoutMs: 35000,
    });
    if (!aiResult.ok) {
      return res.json({ ok: false, reason: aiResult.reason });
    }
    let rawText = aiResult.text;

    rawText = stripAiReasoningBlocks(rawText);
    const paragraphs = parseObservationLines(rawText);
    if (paragraphs.length === 0) {
      return res.json({ ok: false, reason: 'AI provider returned an empty observation.' });
    }

    const updatedAt = new Date().toISOString();
    const observation = {
      provider: activeProvider.name,
      model: aiModel,
      paragraphs,
      updatedBy: req.adminUser || 'admin',
      updatedAt,
    };

    await conn.run(`
      UPDATE diagnostic_charts
      SET observation_json = '${esc(JSON.stringify(observation))}', updated_at = CURRENT_TIMESTAMP
      WHERE chart_id = '${esc(chartId)}'
    `);
    await conn.run('CHECKPOINT;');
    return res.json({ ok: true, chartId, observation });
  } catch (err) {
    console.error('[dashboard-api] AI chart observation failed:', err.message);
    return res.json({ ok: false, reason: err?.message || 'AI observation generation failed.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

// ============================================================
// ADMIN CHART STUDIO — WHITELISTED DUCKDB QUERY ENGINE (LAB)
// ============================================================

app.post('/api/chart-studio/values', requireAdmin, async (req, res) => {
  const { dbPath, excludedLabels, includedLabels } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }
  const body = req.body || {};
  const applyGlobalFilters = body.applyGlobalFilters !== false;
  const rawRunIds = (Array.isArray(body.runIds) ? body.runIds : [])
    .map((id) => String(id || '').replace(/^vault-[a-z0-9_]+-/i, '').trim())
    .filter(Boolean);
  if (rawRunIds.length === 0) {
    return res.json({
      ok: true,
      values: { run_id: [], app_name: [], scenario: [], transaction: [], response_code: [], success: [] },
    });
  }

  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const tbl = tbls.includes('performance_history')
      ? 'performance_history'
      : tbls.find((t) => t.startsWith('performance_history_'));
    if (!tbl) {
      return res.json({
        ok: true,
        values: { run_id: [], app_name: [], scenario: [], transaction: [], response_code: [], success: [] },
      });
    }

    const colSet = new Set((await queryAll(conn, `DESCRIBE ${tbl}`)).map((r) => String(r.column_name)));
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const dimExprs = {
      run_id: "CONCAT('#', CAST(run_id AS VARCHAR))",
      app_name: "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'Default App')",
      scenario: "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')",
      transaction: "COALESCE(NULLIF(TRIM(CAST(label AS VARCHAR)), ''), 'Unknown')",
      response_code: colSet.has('responseCode')
        ? "COALESCE(NULLIF(REGEXP_REPLACE(CAST(responseCode AS VARCHAR), '\\.0$', ''), ''), 'N/A')"
        : "'N/A'",
      success: `CASE WHEN (${isPassExpr}) THEN 'Pass' ELSE 'Fail' END`,
    };

    const runListSql = rawRunIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    let where = `CAST(run_id AS VARCHAR) IN (${runListSql}) AND elapsed IS NOT NULL`;
    for (const s of HARDCODED_EXCLUDED_SUBSTRINGS) {
      where += ` AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%${s.replace(/'/g, "''")}%'`;
    }
    if (applyGlobalFilters) {
      if (excludedLabels.length > 0) {
        where += ` AND label NOT IN (${excludedLabels.map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')})`;
      }
      where += buildInclusionSqlClause(includedLabels);
    }

    const keys = Object.keys(dimExprs);
    const results = await Promise.all(
      keys.map((k) => {
        const orderSql =
          k === 'run_id'
            ? 'MAX(timestamp) DESC NULLS LAST, MAX(sequence_num) DESC'
            : 'c DESC';
        return queryAll(
          conn,
          `SELECT ${dimExprs[k]} AS v, COUNT(*) AS c FROM ${tbl} WHERE ${where} GROUP BY 1 ORDER BY ${orderSql} LIMIT 200`
        );
      })
    );
    const values = {};
    keys.forEach((k, idx) => {
      values[k] = results[idx].map((r) => String(r.v ?? '')).filter(Boolean);
    });
    return res.json({ ok: true, values });
  } catch (err) {
    console.error('[dashboard-api] Chart Studio values failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to load dimension values.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.post('/api/chart-studio/query', requireAdmin, async (req, res) => {
  const startedAt = Date.now();
  const { dbPath, excludedLabels, includedLabels, timezone } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'DuckDB vault not found.' });
  }

  const body = req.body || {};
  const chartType = ['grouped-bar', 'stacked-bar', 'line', 'area', 'scatter'].includes(body.chartType)
    ? body.chartType
    : 'grouped-bar';
  const DIM_IDS = new Set([
    'run_id',
    'app_name',
    'scenario',
    'transaction',
    'response_code',
    'success',
    'time_bucket',
    'elapsed_bucket',
    'rt_bin',
  ]);
  const MEASURE_IDS = new Set([
    'tx_count',
    'tps',
    'elapsed',
    'error_rate',
    'error_count',
    'bytes',
    'sent_bytes',
    'latency',
    'connect',
    'download_time',
    'active_vus',
  ]);
  const ALLOWED_TIME_BUCKETS = [5, 10, 15, 30, 60, 300];
  const parsedTimeBucket = Math.round(Number(body.timeBucketSecs));
  const timeBucketSecs = ALLOWED_TIME_BUCKETS.includes(parsedTimeBucket) ? parsedTimeBucket : 60;
  const timeBucketLabel = timeBucketSecs < 60 ? `${timeBucketSecs}s` : `${Math.round(timeBucketSecs / 60)}m`;
  const parsedBin = Math.round(Number(body.binMs));
  const binMs = Number.isFinite(parsedBin) ? Math.min(10000, Math.max(10, parsedBin)) : 250;

  const DIM_LABELS = {
    run_id: 'Test ID',
    app_name: 'Application',
    scenario: 'Scenario',
    transaction: 'Transaction',
    response_code: 'HTTP Status',
    success: 'Pass / Fail',
    time_bucket: `Time (${timeBucketLabel})`,
    elapsed_bucket: `Elapsed (${timeBucketLabel})`,
    rt_bin: `RT Bin (${binMs}ms)`,
  };
  const MEASURE_META = {
    tx_count: { label: 'Transaction Count', unit: 'tx', supportsAgg: false },
    tps: { label: 'Throughput', unit: 'TPS', supportsAgg: false },
    elapsed: { label: 'Response Time', unit: 'ms', supportsAgg: true },
    error_rate: { label: 'Error Rate', unit: '%', supportsAgg: false },
    error_count: { label: 'Error Count', unit: 'err', supportsAgg: false },
    bytes: { label: 'Bytes Received', unit: 'B', supportsAgg: true },
    sent_bytes: { label: 'Bytes Sent', unit: 'B', supportsAgg: true },
    latency: { label: 'Latency (TTFB)', unit: 'ms', supportsAgg: true },
    connect: { label: 'Connect Time', unit: 'ms', supportsAgg: true },
    download_time: { label: 'Download Time', unit: 'ms', supportsAgg: true },
    active_vus: { label: 'Active VUs', unit: 'VUs', supportsAgg: false },
  };

  const normalizeShelf = (arr) => {
    const dims = [];
    const measures = [];
    const seenDim = new Set();
    const seenMeas = new Set();
    for (const item of Array.isArray(arr) ? arr : []) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      if (DIM_IDS.has(id) && !seenDim.has(id) && dims.length < 3) {
        seenDim.add(id);
        dims.push(id);
      } else if (MEASURE_IDS.has(id)) {
        const agg = String(item?.agg || 'p95').toLowerCase();
        const mk = `${id}:${agg}`;
        if (!seenMeas.has(mk) && measures.length < 3) {
          seenMeas.add(mk);
          measures.push({ id, agg });
        }
      }
    }
    return { dims, measures };
  };

  const colShelf = normalizeShelf(body.columns);
  const rowShelf = normalizeShelf(body.rows);
  const colorField = body.colorField && DIM_IDS.has(String(body.colorField).trim())
    ? String(body.colorField).trim()
    : null;
  const parsedTopN = Math.round(Number(body.topN));
  const topN = Number.isFinite(parsedTopN) && parsedTopN > 0 ? Math.min(200, parsedTopN) : 20;
  const sortDir = body.sortDir === 'asc' || body.sortDir === 'label' ? body.sortDir : 'desc';
  const applyGlobalFilters = body.applyGlobalFilters !== false;

  const rawRunIds = (Array.isArray(body.runIds) ? body.runIds : [])
    .map((id) => String(id || '').replace(/^vault-[a-z0-9_]+-/i, '').trim())
    .filter(Boolean);

  if (rawRunIds.length === 0) {
    return res.status(400).json({ ok: false, error: 'Select at least one Test ID.' });
  }
  if (
    colShelf.dims.length + colShelf.measures.length === 0 ||
    rowShelf.dims.length + rowShelf.measures.length === 0
  ) {
    return res.status(400).json({ ok: false, error: 'Drop fields onto both Columns and Rows.' });
  }

  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    const tbl = tbls.includes('performance_history')
      ? 'performance_history'
      : tbls.find((t) => t.startsWith('performance_history_'));
    if (!tbl) {
      return res.json({ ok: true, mode: chartType, series: [], panels: [], rawRows: [], generatedSql: '', elapsedMs: 0 });
    }

    const colSet = new Set((await queryAll(conn, `DESCRIBE ${tbl}`)).map((r) => String(r.column_name)));
    const isPassExpr = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const dimExprMap = {
      run_id: "CONCAT('#', CAST(run_id AS VARCHAR))",
      app_name: "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'Default App')",
      scenario: "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')",
      transaction: "COALESCE(NULLIF(TRIM(CAST(label AS VARCHAR)), ''), 'Unknown')",
      response_code: colSet.has('responseCode')
        ? "COALESCE(NULLIF(REGEXP_REPLACE(CAST(responseCode AS VARCHAR), '\\.0$', ''), ''), 'N/A')"
        : "'N/A'",
      success: `CASE WHEN (${isPassExpr}) THEN 'Pass' ELSE 'Fail' END`,
      time_bucket: `CAST(FLOOR(epoch(timestamp) / ${timeBucketSecs}) * ${timeBucketSecs} AS BIGINT)`,
      elapsed_bucket: `CAST(FLOOR(GREATEST(epoch(timestamp) - _run_start_ep, 0) / ${timeBucketSecs}) * ${timeBucketSecs} AS BIGINT)`,
      rt_bin: `CAST(FLOOR(GREATEST(elapsed, 0) / ${binMs}) * ${binMs} AS BIGINT)`,
    };

    const hasTimeDim = [...colShelf.dims, ...rowShelf.dims].some(
      (d) => d === 'time_bucket' || d === 'elapsed_bucket'
    );
    const needsElapsedBucket = [...colShelf.dims, ...rowShelf.dims, colorField].includes('elapsed_bucket');

    const buildMeasureExpr = (field, agg) => {
      const safeAgg = ['avg', 'p50', 'p90', 'p95', 'p99', 'max', 'min', 'sum', 'count'].includes(agg)
        ? agg
        : 'avg';
      const wrapCol = (colExpr) => {
        if (safeAgg === 'sum') return `ROUND(SUM(${colExpr}), 1)`;
        if (safeAgg === 'max') return `ROUND(MAX(${colExpr}), 1)`;
        if (safeAgg === 'min') return `ROUND(MIN(${colExpr}), 1)`;
        if (safeAgg === 'p50') return `ROUND(QUANTILE_CONT(${colExpr}, 0.50), 1)`;
        if (safeAgg === 'p90') return `ROUND(QUANTILE_CONT(${colExpr}, 0.90), 1)`;
        if (safeAgg === 'p95') return `ROUND(QUANTILE_CONT(${colExpr}, 0.95), 1)`;
        if (safeAgg === 'p99') return `ROUND(QUANTILE_CONT(${colExpr}, 0.99), 1)`;
        if (safeAgg === 'count') return 'COUNT(*)';
        return `ROUND(AVG(${colExpr}), 1)`;
      };
      switch (field) {
        case 'tx_count':
          return 'COUNT(*)';
        case 'tps':
          return hasTimeDim
            ? `ROUND(COUNT(*) * 1.0 / ${timeBucketSecs}, 2)`
            : "ROUND(COUNT(*) * 1.0 / GREATEST(date_diff('milliseconds', MIN(timestamp), MAX(timestamp)) / 1000.0, 1.0), 2)";
        case 'error_count':
          return `SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END)`;
        case 'error_rate':
          return `ROUND(100.0 * SUM(CASE WHEN NOT (${isPassExpr}) THEN 1 ELSE 0 END) / GREATEST(COUNT(*), 1), 2)`;
        case 'elapsed':
          return wrapCol('GREATEST(elapsed, 0)');
        case 'bytes':
          return colSet.has('bytes') ? wrapCol('COALESCE(bytes, 0)') : '0';
        case 'sent_bytes':
          return colSet.has('sentBytes') ? wrapCol('COALESCE(sentBytes, 0)') : '0';
        case 'latency':
          return colSet.has('Latency') ? wrapCol('COALESCE(Latency, 0)') : '0';
        case 'connect':
          return colSet.has('Connect') ? wrapCol('COALESCE(Connect, 0)') : '0';
        case 'download_time':
          return colSet.has('Latency')
            ? wrapCol('GREATEST(GREATEST(elapsed, 0) - GREATEST(LEAST(COALESCE(Latency, 0), GREATEST(elapsed, 0)), 0), 0)')
            : '0';
        case 'active_vus':
          return colSet.has('allThreads') && colSet.has('thread_group') && colSet.has('threadName')
            ? "GREATEST(COALESCE(MAX(TRY_CAST(allThreads AS INTEGER)), 0), COUNT(DISTINCT CONCAT(COALESCE(CAST(thread_group AS VARCHAR), ''), '|', COALESCE(CAST(threadName AS VARCHAR), ''))))"
            : colSet.has('allThreads')
            ? 'COALESCE(MAX(TRY_CAST(allThreads AS INTEGER)), 0)'
            : colSet.has('threadName')
            ? 'COUNT(DISTINCT threadName)'
            : '0';
        default:
          return null;
      }
    };

    const runListSql = rawRunIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    let where = `CAST(run_id AS VARCHAR) IN (${runListSql}) AND elapsed IS NOT NULL`;
    for (const s of HARDCODED_EXCLUDED_SUBSTRINGS) {
      where += ` AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%${s.replace(/'/g, "''")}%'`;
    }
    if (applyGlobalFilters) {
      if (excludedLabels.length > 0) {
        where += ` AND label NOT IN (${excludedLabels.map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')})`;
      }
      where += buildInclusionSqlClause(includedLabels);
    }

    // Apply inline Dimension pill filters (strictly whitelisted)
    const rawFilters = body.filters && typeof body.filters === 'object' ? body.filters : {};
    const FILTERABLE_DIMS = ['run_id', 'app_name', 'scenario', 'transaction', 'response_code', 'success'];
    for (const dk of FILTERABLE_DIMS) {
      const f = rawFilters[dk];
      if (!f || !Array.isArray(f.values) || f.values.length === 0) continue;
      const mode = f.mode === 'exclude' ? 'exclude' : 'include';
      where += buildSqlFilterClause(dimExprMap[dk], f.values, mode);
    }

    const STUDIO_PALETTE = [
      '#06B6D4',
      '#A855F7',
      '#F59E0B',
      '#10B981',
      '#EC4899',
      '#6366F1',
      '#14B8A6',
      '#F97316',
    ];

    const fmtMeasureLabel = (m) => {
      const meta = MEASURE_META[m.id] || { label: m.id, unit: '', supportsAgg: false };
      const prefix = meta.supportsAgg ? `${m.agg.toUpperCase()} ` : '';
      const suffix = meta.unit && !meta.label.includes(`(${meta.unit})`) && meta.unit !== 'tx' && meta.unit !== 'err'
        ? ` (${meta.unit})`
        : '';
      return `${prefix}${meta.label}${suffix}`;
    };

    const fmtElapsedOffset = (secs) => {
      const total = Math.max(0, Math.round(Number(secs) || 0));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      const mm = String(m).padStart(2, '0');
      const ss = String(s).padStart(2, '0');
      return h > 0 ? `+${h}:${mm}:${ss}` : `+${mm}:${ss}`;
    };

    const fmtDimVal = (fieldId, rawVal) => {
      if (fieldId === 'rt_bin') {
        const n = toNum(rawVal, 0);
        return `${n.toLocaleString()}–${(n + binMs).toLocaleString()}`;
      }
      if (fieldId === 'time_bucket') {
        return timeBucketSecs < 60
          ? formatHms(toNum(rawVal, 0) * 1000, timezone)
          : formatHm(toNum(rawVal, 0), timezone);
      }
      if (fieldId === 'elapsed_bucket') {
        return fmtElapsedOffset(toNum(rawVal, 0));
      }
      return String(rawVal ?? '');
    };

    const ctePrefix = needsElapsedBucket
      ? `WITH run_starts AS (SELECT CAST(run_id AS VARCHAR) AS _rs_rid, MIN(epoch(timestamp)) AS _run_start_ep FROM ${tbl} WHERE CAST(run_id AS VARCHAR) IN (${runListSql}) GROUP BY 1)\n      `
      : '';
    const fromClause = needsElapsedBucket
      ? `${tbl} JOIN run_starts ON CAST(${tbl}.run_id AS VARCHAR) = run_starts._rs_rid`
      : tbl;

    const buildSeries = (rows, samplesKey = 'samples') => {
      const seriesVol = new Map();
      for (const r of rows) {
        const sn = String(r.series_name || 'Value');
        seriesVol.set(sn, (seriesVol.get(sn) || 0) + toNum(r[samplesKey], 1));
      }
      const sorted = [...seriesVol.entries()].sort((a, b) => b[1] - a[1]);
      const top = sorted.slice(0, 8);
      const nameToKey = new Map();
      const series = top.map(([label], idx) => {
        const key = `s${idx}`;
        nameToKey.set(label, key);
        return { key, label, color: STUDIO_PALETTE[idx % STUDIO_PALETTE.length] };
      });
      if (sorted.length > 8) {
        series.push({
          key: 's_other',
          label: `Other (${sorted.length - 8})`,
          color: '#64748B',
        });
      }
      return { series, nameToKey };
    };

    const isScatter =
      colShelf.measures.length >= 1 &&
      rowShelf.measures.length >= 1 &&
      ((colShelf.dims.length === 0 && rowShelf.dims.length === 0) || chartType === 'scatter');

    // ------------------------------------------------------------------
    // 1. SCATTER MODE (Measure on Columns + Measure on Rows)
    // ------------------------------------------------------------------
    if (isScatter) {
      const xm = colShelf.measures[0];
      const ym = rowShelf.measures[0];
      const xMeasure = buildMeasureExpr(xm.id, xm.agg);
      const yMeasure = buildMeasureExpr(ym.id, ym.agg);
      const facetDim = colShelf.dims[0] || rowShelf.dims[0] || null;
      const cExpr = colorField && dimExprMap[colorField] ? dimExprMap[colorField] : "'All'";
      const sExpr = facetDim && dimExprMap[facetDim] ? dimExprMap[facetDim] : "'All'";
      const pointLabelExpr = dimExprMap.transaction;

      const sql = `
        ${ctePrefix}SELECT
          ${sExpr} AS panel_key,
          ${cExpr} AS series_name,
          ${pointLabelExpr} AS point_label,
          ${xMeasure} AS x_val,
          ${yMeasure} AS y_val,
          COUNT(*) AS samples
        FROM ${fromClause}
        WHERE ${where}
        GROUP BY 1, 2, 3
        ORDER BY samples DESC
        LIMIT 300
      `.trim();

      const rows = await queryAll(conn, sql);
      const { series, nameToKey } = buildSeries(rows);
      const panelMap = new Map();
      const rawRows = [];
      for (const r of rows) {
        const pk = String(r.panel_key || 'All');
        const sn = String(r.series_name || 'All');
        const sk = nameToKey.get(sn) || 's_other';
        const pt = {
          x: toNum(r.x_val, 0),
          y: toNum(r.y_val, 0),
          label: String(r.point_label || ''),
          seriesKey: sk,
          seriesLabel: sn,
          samples: toNum(r.samples, 0),
        };
        if (!panelMap.has(pk)) panelMap.set(pk, []);
        panelMap.get(pk).push(pt);
        rawRows.push({
          ...(facetDim ? { [facetDim]: pk } : {}),
          ...(colorField ? { series: sn } : {}),
          transaction: pt.label,
          [xm.id]: pt.x,
          [ym.id]: pt.y,
          samples: pt.samples,
        });
      }

      const panels = [...panelMap.entries()].slice(0, 6).map(([panelKey, points]) => ({
        panelKey,
        points,
      }));

      return res.json({
        ok: true,
        layout: 'scatter',
        mode: 'scatter',
        xLabel: fmtMeasureLabel(xm),
        yLabel: fmtMeasureLabel(ym),
        series,
        panels,
        rawRows: rawRows.slice(0, 200),
        generatedSql: sql,
        elapsedMs: Date.now() - startedAt,
      });
    }

    // ------------------------------------------------------------------
    // 2. HORIZONTAL TABLEAU BAR GRID (Measure(s) on Columns + Dim(s) on Rows)
    // ------------------------------------------------------------------
    const isHorizontalGrid = colShelf.measures.length >= 1 && rowShelf.dims.length >= 1;
    if (isHorizontalGrid) {
      const rDims = rowShelf.dims;
      const cMeasures = colShelf.measures;
      const facetColDim = colShelf.dims.length >= 1 && cMeasures.length === 1 ? colShelf.dims[0] : null;
      const cExpr = colorField && dimExprMap[colorField] ? dimExprMap[colorField] : "'Value'";

      const selectParts = [
        ...rDims.map((f, i) => `${dimExprMap[f]} AS r_${i}`),
        ...(facetColDim ? [`${dimExprMap[facetColDim]} AS facet_col`] : []),
        `${cExpr} AS series_name`,
        ...cMeasures.map((m, i) => `${buildMeasureExpr(m.id, m.agg)} AS m_${i}`),
        'COUNT(*) AS samples',
      ];
      const dimColCount = rDims.length + (facetColDim ? 1 : 0) + 1; // + series_name
      const groupBy = Array.from({ length: dimColCount }, (_, i) => i + 1).join(', ');
      const orderBy = Array.from({ length: rDims.length }, (_, i) => `${i + 1} ASC`).join(', ');

      const sql = `
        ${ctePrefix}SELECT
          ${selectParts.join(',\n          ')}
        FROM ${fromClause}
        WHERE ${where}
        GROUP BY ${groupBy}
        ORDER BY ${orderBy}
      `.trim();

      const rows = await queryAll(conn, sql);
      const { series, nameToKey } = buildSeries(rows);

      // Build tracks: either one per facet_col value (up to 6) OR one per Measure (up to 3)
      const tracks = [];
      if (facetColDim) {
        const facetVals = [...new Set(rows.map((r) => fmtDimVal(facetColDim, r.facet_col)))]
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, 6);
        const unit = MEASURE_META[cMeasures[0].id]?.unit || '';
        const mLabel = fmtMeasureLabel(cMeasures[0]);
        for (const fv of facetVals) {
          tracks.push({ key: `f:${fv}`, label: fv, subtitle: mLabel, unit, measureIdx: 0, facetVal: fv, maxVal: 0 });
        }
      } else {
        cMeasures.forEach((m, idx) => {
          tracks.push({
            key: `m:${idx}`,
            label: fmtMeasureLabel(m),
            subtitle: '',
            unit: MEASURE_META[m.id]?.unit || '',
            measureIdx: idx,
            facetVal: null,
            maxVal: 0,
          });
        });
      }

      // Accumulate rows by rowKey
      const rowMap = new Map(); // rowKey -> { cols, rawParts, sortTotal, numKey, trackValues }
      const rawRows = [];
      for (const r of rows) {
        const rawParts = rDims.map((f, i) => (f === 'rt_bin' ? String(toNum(r[`r_${i}`], 0)) : String(r[`r_${i}`] ?? '')));
        const fmtParts = rDims.map((f, i) => fmtDimVal(f, r[`r_${i}`]));
        const rowKey = rawParts.join('\u001f');
        const sn = String(r.series_name || 'Value');
        const sk = nameToKey.get(sn) || 's_other';

        if (!rowMap.has(rowKey)) {
          rowMap.set(rowKey, {
            rowKey,
            cols: fmtParts,
            sortTotal: 0,
            numKey:
              rDims.length === 1 &&
              (rDims[0] === 'rt_bin' || rDims[0] === 'time_bucket' || rDims[0] === 'elapsed_bucket')
                ? Number(rawParts[0])
                : 0,
            trackValues: {},
          });
        }
        const entry = rowMap.get(rowKey);
        entry.sortTotal += toNum(r.m_0, 0);

        if (facetColDim) {
          const fv = fmtDimVal(facetColDim, r.facet_col);
          const tk = `f:${fv}`;
          if (!entry.trackValues[tk]) entry.trackValues[tk] = {};
          entry.trackValues[tk][sk] = Number(((entry.trackValues[tk][sk] || 0) + toNum(r.m_0, 0)).toFixed(2));
        } else {
          cMeasures.forEach((_, idx) => {
            const tk = `m:${idx}`;
            if (!entry.trackValues[tk]) entry.trackValues[tk] = {};
            entry.trackValues[tk][sk] = Number(((entry.trackValues[tk][sk] || 0) + toNum(r[`m_${idx}`], 0)).toFixed(2));
          });
        }

        const rawObj = {};
        rDims.forEach((f, i) => { rawObj[f] = fmtParts[i]; });
        if (facetColDim) rawObj[facetColDim] = fmtDimVal(facetColDim, r.facet_col);
        if (colorField) rawObj.series = sn;
        cMeasures.forEach((m, i) => { rawObj[fmtMeasureLabel(m)] = toNum(r[`m_${i}`], 0); });
        rawObj.samples = toNum(r.samples, 0);
        rawRows.push(rawObj);
      }

      // Rank topN rows
      let selectedRows = [...rowMap.values()];
      if (rDims.length === 1 && rDims[0] === 'rt_bin') {
        selectedRows.sort((a, b) => a.numKey - b.numKey);
        selectedRows = selectedRows.slice(0, 60);
      } else if (rDims.length === 1 && (rDims[0] === 'time_bucket' || rDims[0] === 'elapsed_bucket')) {
        selectedRows.sort((a, b) => a.numKey - b.numKey);
        if (selectedRows.length > 600) selectedRows = selectedRows.slice(0, 600);
      } else if (sortDir === 'label') {
        selectedRows.sort((a, b) => a.cols.join(' | ').localeCompare(b.cols.join(' | ')));
        selectedRows = selectedRows.slice(0, topN);
      } else if (sortDir === 'asc') {
        selectedRows.sort((a, b) => a.sortTotal - b.sortTotal);
        selectedRows = selectedRows.slice(0, topN);
      } else {
        selectedRows.sort((a, b) => b.sortTotal - a.sortTotal);
        selectedRows = selectedRows.slice(0, topN);
      }

      // Contiguous hierarchical grouping so outer Tableau cells merge cleanly!
      if (rDims.length >= 2) {
        const groupTotals0 = new Map();
        const groupTotals1 = new Map();
        for (const row of selectedRows) {
          const g0 = row.cols[0];
          groupTotals0.set(g0, (groupTotals0.get(g0) || 0) + row.sortTotal);
          if (rDims.length >= 3) {
            const g1 = `${g0}\u001f${row.cols[1]}`;
            groupTotals1.set(g1, (groupTotals1.get(g1) || 0) + row.sortTotal);
          }
        }
        selectedRows.sort((a, b) => {
          if (a.cols[0] !== b.cols[0]) {
            if (sortDir === 'label') return a.cols[0].localeCompare(b.cols[0]);
            if (sortDir === 'asc') return (groupTotals0.get(a.cols[0]) || 0) - (groupTotals0.get(b.cols[0]) || 0);
            return (groupTotals0.get(b.cols[0]) || 0) - (groupTotals0.get(a.cols[0]) || 0);
          }
          if (rDims.length >= 3 && a.cols[1] !== b.cols[1]) {
            const ka = `${a.cols[0]}\u001f${a.cols[1]}`;
            const kb = `${b.cols[0]}\u001f${b.cols[1]}`;
            if (sortDir === 'label') return a.cols[1].localeCompare(b.cols[1]);
            if (sortDir === 'asc') return (groupTotals1.get(ka) || 0) - (groupTotals1.get(kb) || 0);
            return (groupTotals1.get(kb) || 0) - (groupTotals1.get(ka) || 0);
          }
          if (sortDir === 'label') return (a.cols[rDims.length - 1] || '').localeCompare(b.cols[rDims.length - 1] || '');
          if (sortDir === 'asc') return a.sortTotal - b.sortTotal;
          return b.sortTotal - a.sortTotal;
        });
      }

      // Compute track max values (accounting for stacked vs grouped)
      const isStacked = chartType === 'stacked-bar';
      for (const tr of tracks) {
        let maxV = 0;
        for (const row of selectedRows) {
          const vals = row.trackValues[tr.key] || {};
          if (isStacked) {
            const sum = series.reduce((acc, s) => acc + Number(vals[s.key] || 0), 0);
            if (sum > maxV) maxV = sum;
          } else {
            for (const s of series) {
              const v = Number(vals[s.key] || 0);
              if (v > maxV) maxV = v;
            }
          }
        }
        tr.maxVal = maxV;
      }

      return res.json({
        ok: true,
        layout: 'horizontal-grid',
        mode: isStacked ? 'stacked-bar' : 'grouped-bar',
        rowDimHeaders: rDims.map((f) => DIM_LABELS[f] || f),
        isFacetTracks: Boolean(facetColDim),
        tracks: tracks.map(({ key, label, subtitle, unit, maxVal }) => ({ key, label, subtitle, unit, maxVal })),
        series,
        gridRows: selectedRows.map(({ rowKey, cols, trackValues }) => ({ rowKey, cols, trackValues })),
        rawRows: rawRows.slice(0, 200),
        generatedSql: sql,
        elapsedMs: Date.now() - startedAt,
      });
    }

    // ------------------------------------------------------------------
    // 3. VERTICAL CHARTS (Dim(s) on Columns + Measure(s) on Rows)
    // ------------------------------------------------------------------
    const isVerticalCharts = rowShelf.measures.length >= 1 && colShelf.dims.length >= 1;
    if (!isVerticalCharts) {
      return res.status(400).json({
        ok: false,
        error: 'Combine Dimensions (blue) and Measures (green) across Columns and Rows — or place a Measure on both for Scatter.',
      });
    }

    const cDims = colShelf.dims;
    const rMeasures = rowShelf.measures;
    const facetRowDim = rowShelf.dims.length >= 1 && rMeasures.length === 1 ? rowShelf.dims[0] : null;
    const hasColPanes = cDims.length >= 2;
    const innerColStart = hasColPanes ? 1 : 0;
    const innerCols = cDims.slice(innerColStart);
    const singleInnerField = innerCols.length === 1 ? innerCols[0] : null;
    const cExpr = colorField && dimExprMap[colorField] ? dimExprMap[colorField] : "'Value'";

    const selectParts = [
      ...(facetRowDim ? [`${dimExprMap[facetRowDim]} AS facet_row`] : []),
      ...cDims.map((f, i) => `${dimExprMap[f]} AS c_${i}`),
      `${cExpr} AS series_name`,
      ...rMeasures.map((m, i) => `${buildMeasureExpr(m.id, m.agg)} AS m_${i}`),
      'COUNT(*) AS samples',
    ];
    const dimColCount = (facetRowDim ? 1 : 0) + cDims.length + 1;
    const groupBy = Array.from({ length: dimColCount }, (_, i) => i + 1).join(', ');
    const orderBy = Array.from({ length: (facetRowDim ? 1 : 0) + cDims.length }, (_, i) => `${i + 1} ASC`).join(', ');

    const sql = `
      ${ctePrefix}SELECT
        ${selectParts.join(',\n        ')}
      FROM ${fromClause}
      WHERE ${where}
      GROUP BY ${groupBy}
      ORDER BY ${orderBy}
    `.trim();

    const rows = await queryAll(conn, sql);
    const { series, nameToKey } = buildSeries(rows);

    // Determine stacked bands: either one per facet_row value (up to 6) OR one per Measure (up to 3)
    const bandSpecs = [];
    if (facetRowDim) {
      const fVals = [...new Set(rows.map((r) => fmtDimVal(facetRowDim, r.facet_row)))]
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 6);
      const mLabel = fmtMeasureLabel(rMeasures[0]);
      const unit = MEASURE_META[rMeasures[0].id]?.unit || '';
      for (const fv of fVals) {
        bandSpecs.push({ bandKey: `f:${fv}`, bandLabel: `${fv} · ${mLabel}`, unit, measureIdx: 0, facetVal: fv });
      }
    } else {
      rMeasures.forEach((m, idx) => {
        bandSpecs.push({
          bandKey: `m:${idx}`,
          bandLabel: fmtMeasureLabel(m),
          unit: MEASURE_META[m.id]?.unit || '',
          measureIdx: idx,
          facetVal: null,
        });
      });
    }

    // Rank categories per column pane (when hasColPanes) or globally (when single col dim)
    const panelXTotals = new Map(); // panelKey -> Map<xKey, { total, label, numKey }>
    const globalXTotals = new Map();

    for (const r of rows) {
      const pk = hasColPanes ? fmtDimVal(cDims[0], r.c_0) : 'All';
      const rawParts = [];
      const fmtParts = [];
      for (let i = innerColStart; i < cDims.length; i++) {
        const f = cDims[i];
        rawParts.push(f === 'rt_bin' ? String(toNum(r[`c_${i}`], 0)) : String(r[`c_${i}`] ?? ''));
        fmtParts.push(fmtDimVal(f, r[`c_${i}`]));
      }
      const xKey = rawParts.join('\u001f');
      const xLabel = fmtParts.join(' › ');
      const numKey =
        singleInnerField === 'rt_bin' ||
        singleInnerField === 'time_bucket' ||
        singleInnerField === 'elapsed_bucket'
          ? Number(rawParts[0])
          : 0;
      const m0 = toNum(r.m_0, 0);

      const gPrev = globalXTotals.get(xKey);
      globalXTotals.set(xKey, { total: (gPrev?.total || 0) + m0, label: xLabel, numKey });

      if (!panelXTotals.has(pk)) panelXTotals.set(pk, new Map());
      const pMap = panelXTotals.get(pk);
      const pPrev = pMap.get(xKey);
      pMap.set(xKey, { total: (pPrev?.total || 0) + m0, label: xLabel, numKey });
    }

    const sortAndSlice = (tMap) => {
      let entries = [...tMap.entries()];
      if (singleInnerField === 'rt_bin') {
        entries.sort((a, b) => a[1].numKey - b[1].numKey);
        if (entries.length > 60) entries = entries.slice(0, 60);
      } else if (singleInnerField === 'time_bucket' || singleInnerField === 'elapsed_bucket') {
        entries.sort((a, b) => a[1].numKey - b[1].numKey);
        if (entries.length > 600) entries = entries.slice(0, 600);
      } else if (sortDir === 'label') {
        entries.sort((a, b) => a[1].label.localeCompare(b[1].label));
        entries = entries.slice(0, topN);
      } else if (sortDir === 'asc') {
        entries.sort((a, b) => a[1].total - b[1].total);
        entries = entries.slice(0, topN);
      } else {
        entries.sort((a, b) => b[1].total - a[1].total);
        entries = entries.slice(0, topN);
      }
      return entries;
    };

    const panelKeys = hasColPanes
      ? [...panelXTotals.keys()].sort((a, b) => a.localeCompare(b)).slice(0, 8)
      : ['All'];

    const panelOrdered = new Map();
    const panelAllowed = new Map();
    if (hasColPanes) {
      for (const pk of panelKeys) {
        const ord = sortAndSlice(panelXTotals.get(pk) || new Map());
        panelOrdered.set(pk, ord);
        panelAllowed.set(pk, new Set(ord.map(([k]) => k)));
      }
    } else {
      const ord = sortAndSlice(globalXTotals);
      panelOrdered.set('All', ord);
      panelAllowed.set('All', new Set(ord.map(([k]) => k)));
    }

    // Pivot: bandKey -> panelKey -> xKey -> seriesKey -> val
    const bandBuckets = new Map();
    for (const bs of bandSpecs) bandBuckets.set(bs.bandKey, new Map());

    const rawRows = [];
    for (const r of rows) {
      const pk = hasColPanes ? fmtDimVal(cDims[0], r.c_0) : 'All';
      if (!panelAllowed.has(pk)) continue;
      const rawParts = [];
      for (let i = innerColStart; i < cDims.length; i++) {
        const f = cDims[i];
        rawParts.push(f === 'rt_bin' ? String(toNum(r[`c_${i}`], 0)) : String(r[`c_${i}`] ?? ''));
      }
      const xKey = rawParts.join('\u001f');
      if (!panelAllowed.get(pk).has(xKey)) continue;

      const sn = String(r.series_name || 'Value');
      const sk = nameToKey.get(sn) || 's_other';

      if (facetRowDim) {
        const fv = fmtDimVal(facetRowDim, r.facet_row);
        const bk = `f:${fv}`;
        if (bandBuckets.has(bk)) {
          const pBuckets = bandBuckets.get(bk);
          if (!pBuckets.has(pk)) pBuckets.set(pk, new Map());
          const xMap = pBuckets.get(pk);
          if (!xMap.has(xKey)) xMap.set(xKey, {});
          const cell = xMap.get(xKey);
          cell[sk] = Number(((cell[sk] || 0) + toNum(r.m_0, 0)).toFixed(2));
        }
      } else {
        rMeasures.forEach((_, idx) => {
          const bk = `m:${idx}`;
          const pBuckets = bandBuckets.get(bk);
          if (!pBuckets.has(pk)) pBuckets.set(pk, new Map());
          const xMap = pBuckets.get(pk);
          if (!xMap.has(xKey)) xMap.set(xKey, {});
          const cell = xMap.get(xKey);
          cell[sk] = Number(((cell[sk] || 0) + toNum(r[`m_${idx}`], 0)).toFixed(2));
        });
      }

      const rawObj = {};
      if (facetRowDim) rawObj[facetRowDim] = fmtDimVal(facetRowDim, r.facet_row);
      cDims.forEach((f, i) => { rawObj[f] = fmtDimVal(f, r[`c_${i}`]); });
      if (colorField) rawObj.series = sn;
      rMeasures.forEach((m, i) => { rawObj[fmtMeasureLabel(m)] = toNum(r[`m_${i}`], 0); });
      rawObj.samples = toNum(r.samples, 0);
      rawRows.push(rawObj);
    }

    const mode = chartType === 'scatter' ? 'grouped-bar' : chartType;
    const rowBands = bandSpecs.map((bs) => {
      const pBuckets = bandBuckets.get(bs.bandKey) || new Map();
      let bandMax = 0;
      const panels = panelKeys.map((pk) => {
        const xMap = pBuckets.get(pk) || new Map();
        const orderedEntries = panelOrdered.get(pk) || [];
        const panelRows = orderedEntries.map(([xKey, meta]) => {
          const cell = xMap.get(xKey) || {};
          const rowObj = { x: meta.label };
          let stackSum = 0;
          for (const s of series) {
            const v = cell[s.key] ?? 0;
            rowObj[s.key] = v;
            if (mode === 'stacked-bar') stackSum += v;
            else if (v > bandMax) bandMax = v;
          }
          if (mode === 'stacked-bar' && stackSum > bandMax) bandMax = stackSum;
          return rowObj;
        });
        return { panelKey: pk, rows: panelRows };
      });
      return {
        bandKey: bs.bandKey,
        bandLabel: bs.bandLabel,
        unit: bs.unit,
        maxVal: bandMax,
        panels,
      };
    });

    return res.json({
      ok: true,
      layout: 'vertical-charts',
      mode,
      xAxisLabel: innerCols.map((f) => DIM_LABELS[f] || f).join(' › '),
      isFacetBands: Boolean(facetRowDim),
      hasColPanes,
      series,
      rowBands,
      rawRows: rawRows.slice(0, 200),
      generatedSql: sql,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (err) {
    console.error('[dashboard-api] Chart Studio query failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Chart Studio query failed.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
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
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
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

app.get('/api/ai-summary/stats', requireAdmin, async (_req, res) => {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ ok: true, count: 0 });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    if (!tbls.includes('ai_summaries')) {
      return res.json({ ok: true, count: 0 });
    }
    const rows = await queryAll(conn, 'SELECT COUNT(*) AS cnt FROM ai_summaries');
    return res.json({ ok: true, count: toNum(rows[0]?.cnt, 0) });
  } catch (err) {
    return res.json({ ok: false, count: 0, error: err?.message });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

app.delete('/api/ai-summary/all', requireAdmin, async (_req, res) => {
  const { dbPath } = loadConfig();
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return res.json({ ok: true, deleted: 0 });
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath);
    conn = await instance.connect();
    const tbls = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
    let deleted = 0;
    if (tbls.includes('ai_summaries')) {
      const cntRows = await queryAll(conn, 'SELECT COUNT(*) AS cnt FROM ai_summaries');
      deleted = toNum(cntRows[0]?.cnt, 0);
      await conn.run('DELETE FROM ai_summaries');
    }
    return res.json({ ok: true, deleted });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to clear saved AI summaries.' });
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
});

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
    const activeProvider = aiConfig.active;
    const aiModel = activeProvider.modelId;
    const urlCheck = validateOutboundAiUrl(activeProvider.url);
    if (!urlCheck.ok) {
      return res.json({ ok: false, reason: urlCheck.reason });
    }

    const apiKey = resolveProviderApiKey(activeProvider.id, sec);
    if (activeProvider.authType !== 'none' && !apiKey) {
      const envHint = activeProvider.envVar ? ` (or set ${activeProvider.envVar})` : '';
      return res.json({
        ok: false,
        reason: `Active AI provider is ${activeProvider.name}, but no API key/token is configured. Add it in Settings → AI Executive Summary${envHint}.`,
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
      if (vars.ramp_up && vars.steady_state && !/ramp[- ]?up/i.test(prompt)) {
        prompt += `\n\nLoad Profile Phases: ${vars.duration_desc} — state both the ramp-up and sustained durations in Paragraph 1.`;
      }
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

    const aiResult = await invokeAiCompletion({
      provider: activeProvider,
      apiKey,
      prompt,
      temperature: 0.3,
      maxOutputTokens: 1536,
      timeoutMs: 35000,
    });
    if (!aiResult.ok) {
      return res.json({ ok: false, reason: aiResult.reason });
    }
    let rawText = sanitizeAiSummaryText(aiResult.text, vars);

    if (!rawText || rawText.length < 30) {
      return res.json({ ok: false, reason: 'AI provider returned an empty response.' });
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
    const providerName = activeProvider.name;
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
  if (s.length <= 16) return '••••••••';
  return `••••${s.slice(-2)}`;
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

  const geminiKey = getStoredSecretForProvider('gemini', sec);
  const amplifyToken = getStoredSecretForProvider('amplify', sec);
  const enrichedProviders = {};
  for (const [id, p] of Object.entries(aiResolved.providers)) {
    const stored = getStoredSecretForProvider(id, sec);
    const envVal = getEnvSecretForProvider(id);
    enrichedProviders[id] = {
      ...p,
      hasKey: Boolean(stored),
      keyMasked: maskSecret(stored),
      hasEnvVar: Boolean(envVal),
    };
  }

  return {
    general: {
      project: String(cfg?.params?.project ?? ''),
      version: String(cfg?.params?.version ?? 'v2.0'),
      reportTheme: (() => {
        const rawT = String(cfg?.params?.report_theme ?? 'cyber-slate').trim().toLowerCase();
        if (rawT === 'light') return 'soft-slate';
        return ['cyber-slate', 'obsidian', 'midnight-indigo', 'soft-slate', 'warm-stone'].includes(rawT)
          ? rawT
          : 'cyber-slate';
      })(),
      darkTheme: resolveWorkspaceThemes(cfg).darkTheme,
      lightTheme: resolveWorkspaceThemes(cfg).lightTheme,
      sourceTimezone: String(cfg?.timezone?.source_timezone ?? 'UTC'),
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
      providers: enrichedProviders,
      aiPromptTemplate: String(cfg.ai_prompt_template || ''),
      chatbotEnabled: cfg.ai_chatbot_enabled === true,
      chatbotAllowViewers: cfg.ai_chatbot_allow_viewers === true,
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
    sources: {
      defaultToolType: sanitizeProfileId(cfg.tool_type || 'jmeter') || 'jmeter',
      profiles: Object.values(mergeToolProfiles(cfg)),
      canonicalFields: CANONICAL_MAPPING_FIELDS,
    },
    confluence: (() => {
      const c = cfg?.confluence && typeof cfg.confluence === 'object' ? cfg.confluence : {};
      const cToken = String(sec?.confluence_token || process.env.PERF_DELTA_CONFLUENCE_TOKEN || '').trim();
      return {
        deploymentType: c.deploymentType === 'datacenter' ? 'datacenter' : 'cloud',
        authType: c.authType === 'pat' ? 'pat' : 'basic',
        baseUrl: String(c.baseUrl || ''),
        email: String(c.email || ''),
        defaultSpaceKey: String(c.defaultSpaceKey || ''),
        defaultParentPageId: String(c.defaultParentPageId || ''),
        attachOfflineHtml: c.attachOfflineHtml !== false,
        attachExcel: c.attachExcel !== false,
        updateIfExists: c.updateIfExists !== false,
        hasToken: Boolean(cToken),
        tokenMasked: maskSecret(cToken),
      };
    })(),
    email: (() => {
      const em = cfg?.email && typeof cfg.email === 'object' ? cfg.email : {};
      const smtpPass = String(sec?.smtp_password || process.env.PERF_DELTA_SMTP_PASSWORD || '').trim();
      return {
        host: String(em.host || ''),
        port: Number(em.port) || 587,
        secure: ['ssl', 'none'].includes(em.secure) ? em.secure : 'starttls',
        user: String(em.user || ''),
        from: String(em.from || ''),
        defaultTo: String(em.defaultTo || ''),
        defaultCc: String(em.defaultCc || ''),
        attachOfflineHtml: em.attachOfflineHtml === true,
        attachExcel: em.attachExcel !== false,
        hasPassword: Boolean(smtpPass),
        passwordMasked: smtpPass ? '••••••••' : '',
      };
    })(),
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

    // 1. Update config.yaml (preserving untouched keys like workload_profile, bin_size)
    if (body.general) {
      const g = body.general;
      cfg.params = cfg.params && typeof cfg.params === 'object' ? cfg.params : {};
      if (g.project !== undefined) cfg.params.project = String(g.project);
      if (g.version !== undefined) cfg.params.version = String(g.version || 'v2.0');
      if (g.darkTheme !== undefined) {
        const rawD = String(g.darkTheme || '').trim().toLowerCase();
        cfg.params.dark_theme = ['cyber-slate', 'obsidian', 'midnight-indigo', 'coastal-dusk'].includes(rawD)
          ? rawD
          : 'cyber-slate';
      }
      if (g.lightTheme !== undefined) {
        const rawL = String(g.lightTheme || '').trim().toLowerCase();
        cfg.params.light_theme = ['soft-slate', 'warm-stone', 'sage-olive'].includes(rawL)
          ? rawL
          : 'soft-slate';
      }
      if (g.reportTheme !== undefined) {
        const rawT = String(g.reportTheme || '').trim().toLowerCase();
        cfg.params.report_theme =
          rawT === 'light'
            ? 'soft-slate'
            : ['cyber-slate', 'obsidian', 'midnight-indigo', 'soft-slate', 'warm-stone'].includes(rawT)
            ? rawT
            : 'cyber-slate';
      }
      cfg.timezone = cfg.timezone && typeof cfg.timezone === 'object' ? cfg.timezone : { source_timezone: 'UTC' };
      if (g.sourceTimezone !== undefined && String(g.sourceTimezone).trim()) {
        cfg.timezone.source_timezone = String(g.sourceTimezone).trim();
      }
      if (g.displayTimezone !== undefined && String(g.displayTimezone).trim()) {
        cfg.timezone.display_timezone = String(g.displayTimezone).trim();
      }
      if (g.showTimezoneAbbr !== undefined) cfg.timezone.show_timezone_abbr = Boolean(g.showTimezoneAbbr);
      if (g.databasePath && String(g.databasePath).trim()) cfg.database_path = String(g.databasePath).trim();
      if (g.slaFilePath && String(g.slaFilePath).trim()) cfg.sla_file_path = String(g.slaFilePath).trim();
      if (g.outputDir && String(g.outputDir).trim()) cfg.output_dir = String(g.outputDir).trim();
    }

    if (body.ai) {
      const a = body.ai;
      const prev = resolveAiProviders(cfg);
      const nextProvidersYaml = {};
      const incomingMap = a.providers && typeof a.providers === 'object' ? a.providers : null;

      // 1. Always preserve built-in presets with any updated URL/model/auth
      for (const [id, preset] of Object.entries(BUILTIN_PROVIDERS)) {
        const inc = incomingMap?.[id] || {};
        const prevEntry = prev.providers[id] || preset;
        const chosenMatches = sanitizeProviderId(a.provider) === id;
        const url = String(inc.url ?? (chosenMatches && a.aiUrl ? a.aiUrl : prevEntry.url) ?? preset.url).trim() || preset.url;
        const modelId = String(inc.modelId ?? inc.model_id ?? (chosenMatches && a.aiModelId ? a.aiModelId : prevEntry.modelId) ?? preset.modelId).trim() || preset.modelId;
        const authType = normalizeAuthType(inc.authType || inc.auth_type || prevEntry.authType, preset.format);
        const authHeader = defaultHeaderForAuthType(authType, inc.authHeader || inc.auth_header || prevEntry.authHeader);
        nextProvidersYaml[id] = {
          name: String(inc.name || prevEntry.name || preset.name).trim() || preset.name,
          format: preset.format,
          url,
          model_id: modelId,
          auth_type: authType,
          auth_header: authHeader,
        };
      }

      // 2. Persist custom providers (if incomingMap was sent, it is the source of truth so deletions stick)
      const customSource = incomingMap || prev.providers;
      for (const [rawKey, inc] of Object.entries(customSource)) {
        const id = sanitizeProviderId(rawKey);
        if (!id || BUILTIN_PROVIDERS[id] || !inc || typeof inc !== 'object') continue;
        const format = normalizeFormat(inc.format);
        const authType = normalizeAuthType(inc.authType || inc.auth_type, format);
        const authHeader = defaultHeaderForAuthType(authType, inc.authHeader || inc.auth_header);
        const url = String(inc.url || '').trim();
        const modelId = String(inc.modelId || inc.model_id || '').trim();
        if (!url) continue;
        nextProvidersYaml[id] = {
          name: String(inc.name || id).trim() || id,
          format,
          url,
          model_id: modelId,
          auth_type: authType,
          auth_header: authHeader,
        };
      }

      const requestedProvider = sanitizeProviderId(a.provider);
      const chosenProvider = nextProvidersYaml[requestedProvider]
        ? requestedProvider
        : nextProvidersYaml[prev.provider]
        ? prev.provider
        : 'gemini';

      cfg.ai_provider = chosenProvider;
      cfg.ai_providers = nextProvidersYaml;
      cfg.ai_url = nextProvidersYaml[chosenProvider].url;
      cfg.ai_model_id = nextProvidersYaml[chosenProvider].model_id;
      if (a.aiPromptTemplate !== undefined && String(a.aiPromptTemplate).trim()) {
        cfg.ai_prompt_template = String(a.aiPromptTemplate);
      }
      if (a.chatbotEnabled !== undefined) {
        cfg.ai_chatbot_enabled = Boolean(a.chatbotEnabled);
      }
      if (a.chatbotAllowViewers !== undefined) {
        cfg.ai_chatbot_allow_viewers = Boolean(a.chatbotAllowViewers);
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

    if (body.sources) {
      const src = body.sources;
      if (Array.isArray(src.profiles)) {
        const nextProfiles = {};
        const nextMappings = {};
        for (const p of src.profiles) {
          const id = sanitizeProfileId(p?.id || p?.name);
          if (!id) continue;
          const parserMode = ['wide-csv', 'k6-csv', 'gatling-log'].includes(p.parserMode) ? p.parserMode : 'wide-csv';
          const cleanMap = {};
          if (p.mapping && typeof p.mapping === 'object') {
            for (const [k, v] of Object.entries(p.mapping)) {
              const val = String(v ?? '').trim();
              if (val) cleanMap[k] = val;
            }
          }
          if (parserMode === 'wide-csv') {
            const missing = ['timestamp', 'elapsed', 'label'].filter((reqKey) => !cleanMap[reqKey]);
            if (missing.length > 0) {
              return res.status(400).json({
                ok: false,
                error: `Profile '${p.name || id}' is missing required column mappings: ${missing.join(', ')}.`,
              });
            }
          }
          nextProfiles[id] = {
            name: String(p.name || id).trim(),
            parserMode,
            latencyUnit: p.latencyUnit === 's' ? 's' : 'ms',
            delimiter: ['auto', ',', '\t', ';'].includes(p.delimiter) ? p.delimiter : 'auto',
            fileExtensions: Array.isArray(p.fileExtensions) && p.fileExtensions.length > 0 ? p.fileExtensions.map(String) : ['.csv'],
            description: String(p.description || '').trim(),
            mapping: cleanMap,
          };
          nextMappings[id] = cleanMap;
        }
        cfg.tool_profiles = nextProfiles;
        cfg.tool_mappings = nextMappings;
      }
      if (src.defaultToolType && String(src.defaultToolType).trim()) {
        const requestedDefault = sanitizeProfileId(src.defaultToolType) || 'auto';
        const validProfiles = mergeToolProfiles(cfg);
        cfg.tool_type =
          requestedDefault === 'auto' || validProfiles[requestedDefault]
            ? requestedDefault
            : 'auto';
      }
    }

    if (body.confluence && typeof body.confluence === 'object') {
      const c = body.confluence;
      const prev = cfg.confluence && typeof cfg.confluence === 'object' ? cfg.confluence : {};
      cfg.confluence = {
        deploymentType: c.deploymentType === 'datacenter' ? 'datacenter' : 'cloud',
        authType: c.authType === 'pat' ? 'pat' : 'basic',
        baseUrl: String(c.baseUrl ?? prev.baseUrl ?? '').trim().replace(/\/+$/, ''),
        email: String(c.email ?? prev.email ?? '').trim(),
        defaultSpaceKey: String(c.defaultSpaceKey ?? prev.defaultSpaceKey ?? '').trim(),
        defaultParentPageId: String(c.defaultParentPageId ?? prev.defaultParentPageId ?? '').trim(),
        attachOfflineHtml: c.attachOfflineHtml !== undefined ? Boolean(c.attachOfflineHtml) : prev.attachOfflineHtml !== false,
        attachExcel: c.attachExcel !== undefined ? Boolean(c.attachExcel) : prev.attachExcel !== false,
        updateIfExists: c.updateIfExists !== undefined ? Boolean(c.updateIfExists) : prev.updateIfExists !== false,
      };
    }

    if (body.email && typeof body.email === 'object') {
      const em = body.email;
      const prev = cfg.email && typeof cfg.email === 'object' ? cfg.email : {};
      cfg.email = {
        host: String(em.host ?? prev.host ?? '').trim(),
        port: Math.min(65535, Math.max(1, Number(em.port ?? prev.port) || 587)),
        secure: ['ssl', 'none', 'starttls'].includes(em.secure) ? em.secure : prev.secure || 'starttls',
        user: String(em.user ?? prev.user ?? '').trim(),
        from: String(em.from ?? prev.from ?? '').trim(),
        defaultTo: String(em.defaultTo ?? prev.defaultTo ?? '').trim(),
        defaultCc: String(em.defaultCc ?? prev.defaultCc ?? '').trim(),
        attachOfflineHtml: em.attachOfflineHtml !== undefined ? Boolean(em.attachOfflineHtml) : Boolean(prev.attachOfflineHtml),
        attachExcel: em.attachExcel !== undefined ? Boolean(em.attachExcel) : prev.attachExcel !== false,
      };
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
      sec.ai_provider_keys =
        sec.ai_provider_keys && typeof sec.ai_provider_keys === 'object' ? sec.ai_provider_keys : {};

      if (body.secrets.clearGeminiKey) {
        delete sec.gemini_api_key;
        delete sec.ai_provider_keys.gemini;
        secDirty = true;
      } else if (typeof body.secrets.geminiApiKey === 'string' && body.secrets.geminiApiKey.trim()) {
        const val = body.secrets.geminiApiKey.trim();
        sec.gemini_api_key = val;
        sec.ai_provider_keys.gemini = val;
        secDirty = true;
      }

      if (body.secrets.clearAmplifyToken) {
        delete sec.amplify_token;
        delete sec.ai_provider_keys.amplify;
        secDirty = true;
      } else if (typeof body.secrets.amplifyToken === 'string' && body.secrets.amplifyToken.trim()) {
        const val = body.secrets.amplifyToken.trim();
        sec.amplify_token = val;
        sec.ai_provider_keys.amplify = val;
        secDirty = true;
      }

      if (body.secrets.providerKeys && typeof body.secrets.providerKeys === 'object') {
        for (const [rawId, rawVal] of Object.entries(body.secrets.providerKeys)) {
          const id = sanitizeProviderId(rawId);
          if (!id || typeof rawVal !== 'string' || !rawVal.trim()) continue;
          const val = rawVal.trim();
          sec.ai_provider_keys[id] = val;
          if (id === 'gemini') sec.gemini_api_key = val;
          if (id === 'amplify') sec.amplify_token = val;
          secDirty = true;
        }
      }

      if (Array.isArray(body.secrets.clearProviderKeys)) {
        for (const rawId of body.secrets.clearProviderKeys) {
          const id = sanitizeProviderId(rawId);
          if (!id) continue;
          if (sec.ai_provider_keys[id] !== undefined) {
            delete sec.ai_provider_keys[id];
            secDirty = true;
          }
          if (id === 'gemini' && sec.gemini_api_key !== undefined) {
            delete sec.gemini_api_key;
            secDirty = true;
          }
          if (id === 'amplify' && sec.amplify_token !== undefined) {
            delete sec.amplify_token;
            secDirty = true;
          }
        }
      }

      if (Object.keys(sec.ai_provider_keys).length === 0) {
        delete sec.ai_provider_keys;
      }

      if (body.secrets.clearConfluenceToken) {
        if (sec.confluence_token !== undefined) {
          delete sec.confluence_token;
          secDirty = true;
        }
      } else if (typeof body.secrets.confluenceToken === 'string' && body.secrets.confluenceToken.trim()) {
        sec.confluence_token = body.secrets.confluenceToken.trim();
        secDirty = true;
      }

      if (body.secrets.clearSmtpPassword) {
        if (sec.smtp_password !== undefined) {
          delete sec.smtp_password;
          secDirty = true;
        }
      } else if (typeof body.secrets.smtpPassword === 'string' && body.secrets.smtpPassword.trim()) {
        sec.smtp_password = body.secrets.smtpPassword.trim();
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

function validateOutboundAiUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, reason: 'Invalid AI endpoint URL.' };
  }
  const allowHttp = String(process.env.PERF_DELTA_ALLOW_HTTP_AI || '').toLowerCase() === 'true';
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    return { ok: false, reason: 'AI endpoint URL must use https:// (set PERF_DELTA_ALLOW_HTTP_AI=true for internal HTTP gateways).' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isBlockedHost =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.startsWith('127.') ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:') ||
    host === 'metadata.google.internal';
  if (isBlockedHost && !allowHttp) {
    return { ok: false, reason: 'Loopback and cloud metadata AI endpoint URLs are blocked for security.' };
  }
  return { ok: true, url: parsed.toString() };
}

app.post('/api/settings/test-ai', requireAdmin, async (req, res) => {
  const started = Date.now();
  try {
    const body = req.body || {};
    const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
    const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
    const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
    const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};

    const resolved = resolveAiProviders(cfg);
    const requestedId = sanitizeProviderId(body.provider);
    const savedProvider = requestedId && resolved.providers[requestedId]
      ? resolved.providers[requestedId]
      : resolved.active;

    const format = normalizeFormat(body.format || savedProvider.format);
    const authType = normalizeAuthType(body.authType || savedProvider.authType, format);
    const authHeader = defaultHeaderForAuthType(authType, body.authHeader || savedProvider.authHeader);
    const savedUrl = requestedId && resolved.providers[requestedId]
      ? String(resolved.providers[requestedId].url || '').trim()
      : '';
    const aiUrl = String(body.aiUrl || savedProvider.url || '').trim();
    const aiModel = String(body.aiModelId || savedProvider.modelId || '').trim();
    const providerLabel = String(body.name || savedProvider.name || requestedId || 'AI').trim();

    const urlCheck = validateOutboundAiUrl(aiUrl);
    if (!urlCheck.ok) {
      return res.status(400).json({
        ok: false,
        provider: providerLabel,
        model: aiModel,
        latencyMs: Date.now() - started,
        message: urlCheck.reason,
      });
    }

    const explicitKey = String(
      body.apiKey ||
        (requestedId === 'gemini' ? body.geminiApiKey : '') ||
        (requestedId === 'amplify' ? body.amplifyToken : '') ||
        ''
    ).trim();

    const isCustomUnsavedUrl = Boolean(body.aiUrl && aiUrl !== savedUrl);
    if (authType !== 'none' && isCustomUnsavedUrl && !explicitKey) {
      return res.status(400).json({
        ok: false,
        provider: providerLabel,
        model: aiModel,
        latencyMs: Date.now() - started,
        message: 'For security, enter the API key/token explicitly when testing a custom or unsaved AI URL.',
      });
    }

    const apiKey = authType === 'none'
      ? ''
      : resolveProviderApiKey(requestedId || savedProvider.id, sec, explicitKey);

    if (authType !== 'none' && !apiKey) {
      return res.json({
        ok: false,
        provider: providerLabel,
        model: aiModel,
        latencyMs: Date.now() - started,
        message: `No API key/token entered or saved in secrets.yaml for ${providerLabel}.`,
      });
    }

    const testProvider = {
      id: requestedId || savedProvider.id,
      name: providerLabel,
      format,
      url: aiUrl,
      modelId: aiModel,
      authType,
      authHeader,
    };

    const result = await invokeAiCompletion({
      provider: testProvider,
      apiKey,
      prompt: 'Reply with exactly: OK',
      temperature: 0,
      maxOutputTokens: 16,
      timeoutMs: 15000,
    });

    if (!result.ok) {
      return res.json({
        ok: false,
        provider: providerLabel,
        model: aiModel,
        latencyMs: Date.now() - started,
        message: result.reason,
      });
    }

    return res.json({
      ok: true,
      provider: providerLabel,
      model: aiModel,
      latencyMs: Date.now() - started,
      message: `Connected to ${providerLabel} (${aiModel}) successfully.`,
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
// CONFLUENCE CLOUD / DATA CENTER INTEGRATION (Admin-only)
// ============================================================

function loadSettingsFiles() {
  const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
  const cfg = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
  const secPath = path.join(PROJECT_ROOT, 'secrets.yaml');
  const sec = fs.existsSync(secPath) ? yaml.load(fs.readFileSync(secPath, 'utf8')) || {} : {};
  return { cfg, sec };
}

app.post('/api/confluence/parse-url', requireAdmin, (req, res) => {
  const parsed = parseConfluenceUrl(req.body?.url || '');
  if (!parsed) {
    return res.status(400).json({ ok: false, error: 'Could not parse a valid Confluence URL.' });
  }
  return res.json({ ok: true, ...parsed });
});

app.post('/api/confluence/test', requireAdmin, async (req, res) => {
  const started = Date.now();
  try {
    const { cfg, sec } = loadSettingsFiles();
    const saved = cfg?.confluence && typeof cfg.confluence === 'object' ? cfg.confluence : {};
    const body = req.body || {};

    const deploymentType = body.deploymentType === 'datacenter' ? 'datacenter' : saved.deploymentType === 'datacenter' ? 'datacenter' : 'cloud';
    const authType = body.authType === 'pat' ? 'pat' : body.authType === 'basic' ? 'basic' : saved.authType === 'pat' ? 'pat' : 'basic';
    const baseUrl = String(body.baseUrl || saved.baseUrl || '').trim();
    const email = String(body.email ?? saved.email ?? '').trim();
    const spaceKey = String(body.spaceKey ?? saved.defaultSpaceKey ?? '').trim();
    const parentPageId = String(body.parentPageId ?? saved.defaultParentPageId ?? '').trim();
    const explicitToken = typeof body.token === 'string' ? body.token.trim() : '';
    const token = explicitToken || String(sec?.confluence_token || process.env.PERF_DELTA_CONFLUENCE_TOKEN || '').trim();

    const result = await testConfluenceConnection({
      baseUrl,
      deploymentType,
      authType,
      email,
      token,
      spaceKey,
      parentPageId,
    });
    return res.json({ ...result, latencyMs: Date.now() - started });
  } catch (err) {
    return res.json({
      ok: false,
      latencyMs: Date.now() - started,
      message: err?.message || 'Confluence connection test failed.',
    });
  }
});

app.post('/api/confluence/publish', requireAdmin, express.json({ limit: '15mb' }), async (req, res) => {
  try {
    const { cfg, sec } = loadSettingsFiles();
    const saved = cfg?.confluence && typeof cfg.confluence === 'object' ? cfg.confluence : {};
    const body = req.body || {};

    const deploymentType = body.deploymentType === 'datacenter' ? 'datacenter' : saved.deploymentType === 'datacenter' ? 'datacenter' : 'cloud';
    const authType = body.authType === 'pat' ? 'pat' : body.authType === 'basic' ? 'basic' : saved.authType === 'pat' ? 'pat' : 'basic';
    const baseUrl = String(body.baseUrl || saved.baseUrl || '').trim();
    const email = String(body.email ?? saved.email ?? '').trim();
    const spaceKey = String(body.spaceKey ?? saved.defaultSpaceKey ?? '').trim();
    const parentPageId = String(body.parentPageId ?? saved.defaultParentPageId ?? '').trim();
    const existingPageId = String(body.existingPageId || '').trim();
    const updateIfExists = body.updateIfExists !== undefined ? Boolean(body.updateIfExists) : saved.updateIfExists !== false;
    const token = String(sec?.confluence_token || process.env.PERF_DELTA_CONFLUENCE_TOKEN || '').trim();

    if (!token) {
      return res.status(400).json({
        ok: false,
        error: 'Confluence API token is not configured. Add it in Settings → Confluence.',
      });
    }

    const result = await publishConfluencePage({
      baseUrl,
      deploymentType,
      authType,
      email,
      token,
      spaceKey,
      parentPageId,
      existingPageId,
      updateIfExists,
      title: String(body.title || '').trim(),
      storageXhtml: String(body.storageXhtml || ''),
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
    });
    return res.json(result);
  } catch (err) {
    console.error('[dashboard-api] Confluence publish failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to publish to Confluence.' });
  }
});

// ============================================================
// EMAIL REPORT DELIVERY (SMTP, Admin-only)
// ============================================================

app.post('/api/email/test', requireAdmin, async (req, res) => {
  const started = Date.now();
  try {
    const { cfg, sec } = loadSettingsFiles();
    const saved = cfg?.email && typeof cfg.email === 'object' ? cfg.email : {};
    const body = req.body || {};

    const host = String(body.host ?? saved.host ?? '').trim();
    const port = Number(body.port ?? saved.port) || 587;
    const secure = ['ssl', 'none', 'starttls'].includes(body.secure) ? body.secure : saved.secure || 'starttls';
    const user = String(body.user ?? saved.user ?? '').trim();
    const from = String(body.from ?? saved.from ?? user ?? '').trim();
    const explicitPass = typeof body.password === 'string' ? body.password : '';
    const pass = explicitPass || String(sec?.smtp_password || process.env.PERF_DELTA_SMTP_PASSWORD || '').trim();

    const result = await testSmtpConnection({ host, port, secure, user, pass, from });
    return res.json({ ...result, latencyMs: Date.now() - started });
  } catch (err) {
    return res.json({
      ok: false,
      latencyMs: Date.now() - started,
      message: err?.message || 'SMTP connection test failed.',
    });
  }
});

app.post('/api/email/send', requireAdmin, express.json({ limit: '15mb' }), async (req, res) => {
  try {
    const { cfg, sec } = loadSettingsFiles();
    const saved = cfg?.email && typeof cfg.email === 'object' ? cfg.email : {};
    const body = req.body || {};

    const host = String(saved.host || '').trim();
    const port = Number(saved.port) || 587;
    const secure = ['ssl', 'none', 'starttls'].includes(saved.secure) ? saved.secure : 'starttls';
    const user = String(saved.user || '').trim();
    const from = String(saved.from || user || '').trim();
    const pass = String(sec?.smtp_password || process.env.PERF_DELTA_SMTP_PASSWORD || '').trim();

    if (!host) {
      return res.status(400).json({
        ok: false,
        error: 'SMTP server is not configured. Configure it in Settings → Email (SMTP).',
      });
    }

    const result = await sendPerfDeltaEmail({
      smtp: { host, port, secure, user, pass, from },
      to: String(body.to ?? saved.defaultTo ?? '').trim(),
      cc: String(body.cc ?? saved.defaultCc ?? '').trim(),
      subject: String(body.subject || '').trim(),
      htmlBody: String(body.htmlBody || ''),
      textBody: String(body.textBody || ''),
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
    });

    return res.json(result);
  } catch (err) {
    console.error('[dashboard-api] Email send failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to send email.' });
  }
});

// ============================================================
// ASK PERF-DELTA AI CHATBOT (Toggleable, Grounded in Read-Only DuckDB)
// ============================================================

const chatRateBuckets = new Map();
function checkChatRateLimit(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const maxReqs = 20;
  const arr = (chatRateBuckets.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= maxReqs) {
    chatRateBuckets.set(ip, arr);
    return false;
  }
  arr.push(now);
  chatRateBuckets.set(ip, arr);
  if (chatRateBuckets.size > 500) {
    for (const [k, v] of chatRateBuckets.entries()) {
      if (v.every((t) => now - t >= windowMs)) chatRateBuckets.delete(k);
    }
  }
  return true;
}

async function runReadOnlyChatSql(dbPath, rawSql, maxRows = 50) {
  if (!DuckDBInstance || !fs.existsSync(dbPath)) {
    return { ok: false, error: 'DuckDB vault is unavailable.' };
  }
  const check = isReadOnlySql(rawSql);
  if (!check.ok) {
    return { ok: false, error: check.reason };
  }
  let instance = null;
  let conn = null;
  try {
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
    conn = await instance.connect();
    const rawRows = await queryAll(conn, check.sql);
    const sliced = rawRows.slice(0, maxRows);
    const cols = sliced.length > 0 ? Object.keys(sliced[0]) : [];
    const rows = sliced.map((r) => {
      const out = {};
      for (const c of cols) out[c] = serializeDbCell(r[c]);
      return out;
    });
    return { ok: true, sql: check.sql, totalRows: rawRows.length, rows };
  } catch (err) {
    return { ok: false, error: err?.message || 'DuckDB query failed.' };
  } finally {
    if (conn) conn.closeSync();
    if (instance) instance.closeSync();
  }
}

app.post('/api/ai-chat', async (req, res) => {
  try {
    const { cfg, sec } = loadSettingsFiles();
    if (cfg?.ai_chatbot_enabled !== true) {
      return res.status(403).json({
        ok: false,
        error: 'Ask Perf-Delta AI chatbot is currently disabled. Enable it in Settings → AI Executive Summary.',
      });
    }
    const sess = getSession(req);
    if (!sess && cfg?.ai_chatbot_allow_viewers !== true) {
      return res.status(401).json({
        ok: false,
        error: 'Sign in as Admin to use Ask Perf-Delta AI (or enable Viewer access in Settings).',
      });
    }
    if (!checkChatRateLimit(req)) {
      return res.status(429).json({
        ok: false,
        error: 'Rate limit reached (20 questions per 10 minutes). Please wait a moment.',
      });
    }

    const aiResolved = resolveAiProviders(cfg);
    const activeProvider = aiResolved.active;
    const apiKey = resolveProviderApiKey(activeProvider.id, sec);
    if (activeProvider.authType !== 'none' && !apiKey) {
      return res.status(400).json({
        ok: false,
        error: `Active AI provider (${activeProvider.name}) has no API key configured in Settings.`,
      });
    }

    const body = req.body || {};
    const userMessage = String(body.message || '').trim().slice(0, 1500);
    if (!userMessage) {
      return res.status(400).json({ ok: false, error: 'Message is required.' });
    }
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
    const ctx = body.context && typeof body.context === 'object' ? body.context : {};

    const schemaNote = [
      'DuckDB Read-Only Schema (for cross-run or deep drilldown queries if active context is insufficient):',
      '- agg_run_summary(run_id, project_name, test_name, start_time, end_time, total_samples, failed_samples, avg_ms, p90_ms, p95_ms, p99_ms, max_ms, peak_vus, avg_tps, tool_type)',
      '- agg_scenarios(run_id, app_name, scenario, samples, failed, avg_ms, p90_ms, p95_ms, max_ms, tps)',
      '- agg_endpoints(run_id, app_name, scenario, endpoint, samples, failed, avg_ms, p90_ms, p95_ms, p99_ms, max_ms, tps)',
      '- agg_timeseries(run_id, bucket_ts, samples, errors, avg_ms, p90_ms, p95_ms, p99_ms, active_vus)',
      '- agg_errors(run_id, app_name, scenario, endpoint, url, response_code, response_message, failure_message, count)',
    ].join('\n');

    const historyBlock = history.length
      ? '\nRecent Conversation:\n' +
        history
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content || '').slice(0, 500)}`)
          .join('\n')
      : '';

    const step1Prompt = [
      'You are Ask Perf-Delta AI, a concise, accurate performance engineering assistant.',
      'Rules:',
      '- Use ONLY verified numbers from the Active Run Context or a DuckDB SQL result. Never invent metrics or root causes.',
      '- Keep answers crisp, plain-English, and scannable (use **bold** for key numbers/names and "- " bullets).',
      '- If the Active Run Context below already answers the question, answer directly.',
      '- If you need deeper data (e.g. comparing other historical runs, raw timestamps, or error details not shown), respond ONLY with a single ```sql SELECT ... LIMIT 50 ``` block.',
      '',
      'Active Run Context:',
      JSON.stringify(ctx, null, 2).slice(0, 6000),
      '',
      schemaNote,
      historyBlock,
      '',
      `User Question: ${userMessage}`,
    ].join('\n');

    const step1 = await invokeAiCompletion({
      provider: activeProvider,
      apiKey,
      prompt: step1Prompt,
      temperature: 0.2,
      maxOutputTokens: 1024,
      timeoutMs: 30000,
    });
    if (!step1.ok) {
      return res.status(502).json({ ok: false, error: step1.reason });
    }

    let text1 = sanitizeAiSummaryText(step1.text, {});
    const sqlMatch = text1.match(/```sql\s*([\s\S]*?)```/i);

    let sqlUsed = null;
    let rowCount = 0;

    if (sqlMatch && sqlMatch[1]) {
      const { dbPath } = loadConfig();
      const dbRes = await runReadOnlyChatSql(dbPath, sqlMatch[1].trim(), 50);
      if (dbRes.ok) {
        sqlUsed = dbRes.sql;
        rowCount = dbRes.totalRows;
        const step2Prompt = [
          'You are Ask Perf-Delta AI. Answer the user question using ONLY the verified DuckDB query results and Active Run Context below.',
          'Keep the response concise, plain-English, and scannable (use **bold** for key numbers/names and "- " bullets). Do not output SQL.',
          '',
          `User Question: ${userMessage}`,
          `Executed SQL: ${dbRes.sql}`,
          `Query Result (${dbRes.totalRows} rows, showing up to 50):`,
          JSON.stringify(dbRes.rows, null, 2).slice(0, 6000),
        ].join('\n');

        const step2 = await invokeAiCompletion({
          provider: activeProvider,
          apiKey,
          prompt: step2Prompt,
          temperature: 0.2,
          maxOutputTokens: 1024,
          timeoutMs: 30000,
        });
        if (!step2.ok) {
          return res.status(502).json({ ok: false, error: step2.reason });
        }
        text1 = sanitizeAiSummaryText(step2.text, {});
      } else {
        // If SQL validation/execution failed, ask once without SQL
        const fallbackPrompt = [
          'Answer the user question concisely using only the Active Run Context below (note briefly if historical DB details were unavailable).',
          JSON.stringify(ctx, null, 2).slice(0, 6000),
          `User Question: ${userMessage}`,
        ].join('\n');
        const step2 = await invokeAiCompletion({
          provider: activeProvider,
          apiKey,
          prompt: fallbackPrompt,
          temperature: 0.2,
          maxOutputTokens: 768,
          timeoutMs: 25000,
        });
        if (step2.ok) text1 = sanitizeAiSummaryText(step2.text, {});
      }
    }

    return res.json({
      ok: true,
      answer: text1 || 'No response returned by the AI provider.',
      sqlUsed,
      rowCount,
      provider: activeProvider.name,
      model: activeProvider.modelId,
    });
  } catch (err) {
    console.error('[dashboard-api] /api/ai-chat failed:', err.message);
    return res.status(500).json({ ok: false, error: err?.message || 'AI chat request failed.' });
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
  if (!/^(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|SUMMARIZE)\b/i.test(withoutTrailingSemi)) {
    return {
      ok: false,
      reason: 'Read-Only Explorer: only SELECT, WITH, SHOW, DESCRIBE, EXPLAIN, or SUMMARIZE statements are permitted.',
    };
  }
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|ATTACH|DETACH|COPY|PRAGMA|LOAD|INSTALL|SET)\b/i.test(withoutTrailingSemi)) {
    return {
      ok: false,
      reason: 'Write, DDL, PRAGMA, and extension keywords are blocked in Read-Only Explorer mode.',
    };
  }
  if (/\b(read_text|read_blob|read_csv|read_csv_auto|read_parquet|read_json|read_json_auto|read_ndjson|glob|getenv|duckdb_secrets)\s*\(/i.test(withoutTrailingSemi)) {
    return {
      ok: false,
      reason: 'External file, environment, and secret inspection functions are blocked in Read-Only Explorer mode.',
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
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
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
    instance = await DuckDBInstance.create(dbPath, {
      access_mode: 'READ_ONLY',
      enable_external_access: 'false',
    });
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
