/**
 * Canonical Performance Tool Source Profiles & Auto-Detection (`dashboard-api/toolProfiles.js`)
 *
 * Built-in presets for Apache JMeter, Tricentis NeoLoad, Grafana k6, OpenText LoadRunner,
 * Gatling, and Locust, plus user-defined custom CSV profiles persisted in `config.yaml`.
 */
import fs from 'node:fs';

export const CANONICAL_MAPPING_FIELDS = [
  { key: 'timestamp', label: 'Timestamp', required: true, hint: 'Epoch ms/s or ISO datetime' },
  { key: 'elapsed', label: 'Response Time', required: true, hint: 'Total duration (ms or s)' },
  { key: 'label', label: 'Transaction / Label', required: true, hint: 'Transaction or request name' },
  { key: 'success', label: 'Success / Status Flag', required: false, hint: 'true/false, Pass/Fail, OK/KO, 1/0' },
  { key: 'responseCode', label: 'HTTP Status Code', required: false, hint: 'e.g. 200, 502, 404' },
  { key: 'responseMessage', label: 'Response Message', required: false, hint: 'e.g. OK, Bad Gateway' },
  { key: 'threadName', label: 'Thread / VU Name', required: false, hint: 'Virtual user / thread identifier' },
  { key: 'userPath', label: 'Scenario / User Path', required: false, hint: 'Scenario, group, or user path' },
  { key: 'allThreads', label: 'Active VUs', required: false, hint: 'Concurrent virtual users count' },
  { key: 'Latency', label: 'Server Latency (TTFB)', required: false, hint: 'Time to first byte' },
  { key: 'Connect', label: 'Connect Time', required: false, hint: 'TCP/TLS handshake time' },
  { key: 'bytes', label: 'Bytes Received', required: false, hint: 'Response payload size (bytes)' },
  { key: 'sentBytes', label: 'Bytes Sent', required: false, hint: 'Request payload size (bytes)' },
  { key: 'URL', label: 'Request URL', required: false, hint: 'Target endpoint URL' },
  { key: 'failureMessage', label: 'Failure Message', required: false, hint: 'Assertion or error message' },
];

export const BUILTIN_TOOL_PROFILES = {
  jmeter: {
    id: 'jmeter',
    name: 'Apache JMeter',
    builtIn: true,
    parserMode: 'wide-csv',
    latencyUnit: 'ms',
    delimiter: 'auto',
    fileExtensions: ['.csv', '.jtl'],
    description: 'Standard JMeter CSV / JTL listener output (timeStamp, elapsed, label, Latency, Connect, allThreads).',
    mapping: {
      timestamp: 'timeStamp',
      elapsed: 'elapsed',
      label: 'label',
      responseCode: 'responseCode',
      responseMessage: 'responseMessage',
      threadName: 'threadName',
      dataType: 'dataType',
      success: 'success',
      failureMessage: 'failureMessage',
      bytes: 'bytes',
      sentBytes: 'sentBytes',
      grpThreads: 'grpThreads',
      allThreads: 'allThreads',
      URL: 'URL',
      Latency: 'Latency',
      IdleTime: 'IdleTime',
      Connect: 'Connect',
    },
  },
  neoload: {
    id: 'neoload',
    name: 'Tricentis NeoLoad',
    builtIn: true,
    parserMode: 'wide-csv',
    latencyUnit: 'ms',
    delimiter: 'auto',
    fileExtensions: ['.csv'],
    description: 'NeoLoad raw results CSV export (Time, Response time, Element, User Path, Virtual User ID).',
    mapping: {
      timestamp: 'Time',
      elapsed: 'Response time',
      label: 'Element',
      success: 'Success',
      threadName: 'Virtual User ID',
      userPath: 'User Path',
      population: 'Population',
      responseCode: 'Response code',
      URL: 'URL',
    },
  },
  k6: {
    id: 'k6',
    name: 'Grafana k6',
    builtIn: true,
    parserMode: 'k6-csv',
    latencyUnit: 'ms',
    delimiter: ',',
    fileExtensions: ['.csv'],
    description: 'k6 CSV output (`k6 run --out csv=results.csv`). Automatically extracts `http_req_duration` transactions and joins `vus`.',
    mapping: {
      timestamp: 'timestamp',
      elapsed: 'metric_value',
      label: 'name',
      success: 'expected_response',
      responseCode: 'status',
      userPath: 'scenario',
      URL: 'url',
      failureMessage: 'error',
    },
  },
  loadrunner: {
    id: 'loadrunner',
    name: 'OpenText LoadRunner',
    builtIn: true,
    parserMode: 'wide-csv',
    latencyUnit: 's',
    delimiter: 'auto',
    fileExtensions: ['.csv'],
    description: 'LoadRunner Analysis raw transaction CSV export (converts Response Time in seconds → ms automatically).',
    mapping: {
      timestamp: 'Time',
      elapsed: 'Response Time',
      label: 'Transaction Name',
      success: 'Status',
      threadName: 'Vuser ID',
      userPath: 'Script Name',
      responseCode: 'HTTP Status',
      bytes: 'Bytes Received',
    },
  },
  gatling: {
    id: 'gatling',
    name: 'Gatling',
    builtIn: true,
    parserMode: 'gatling-log',
    latencyUnit: 'ms',
    delimiter: '\t',
    fileExtensions: ['.log', '.tsv', '.csv'],
    description: 'Native Gatling `simulation.log` TSV (`REQUEST` rows with start/end ms) or exported wide CSV.',
    mapping: {
      timestamp: 'startTimestamp',
      elapsed: 'responseTime',
      label: 'requestName',
      success: 'status',
      userPath: 'group',
      failureMessage: 'errorMessage',
    },
  },
  locust: {
    id: 'locust',
    name: 'Locust',
    builtIn: true,
    parserMode: 'wide-csv',
    latencyUnit: 'ms',
    delimiter: ',',
    fileExtensions: ['.csv'],
    description: 'Locust per-request CSV log (`timestamp`, `name`, `response_time`, `status_code`, `response_length`) — note: Locust\'s built-in `--csv` outputs aggregated `*_stats.csv`, not per-request rows.',
    mapping: {
      timestamp: 'timestamp',
      elapsed: 'response_time',
      label: 'name',
      success: 'success',
      responseCode: 'status_code',
      bytes: 'response_length',
      allThreads: 'user_count',
      userPath: 'method',
      failureMessage: 'exception',
    },
  },
};

export function sanitizeProfileId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
}

/**
 * Merge built-in tool profiles with user overrides (`tool_profiles` and legacy `tool_mappings`)
 * from `config.yaml`. Returns a map keyed by profile ID.
 */
export function mergeToolProfiles(config = {}) {
  const merged = {};
  for (const [id, def] of Object.entries(BUILTIN_TOOL_PROFILES)) {
    merged[id] = {
      ...def,
      mapping: { ...def.mapping },
      fileExtensions: [...def.fileExtensions],
    };
  }

  // Apply legacy `tool_mappings` overrides
  if (config.tool_mappings && typeof config.tool_mappings === 'object') {
    for (const [rawId, rawMap] of Object.entries(config.tool_mappings)) {
      const id = sanitizeProfileId(rawId);
      if (!id || !rawMap || typeof rawMap !== 'object') continue;
      if (merged[id]) {
        merged[id].mapping = { ...merged[id].mapping, ...rawMap };
      } else {
        merged[id] = {
          id,
          name: id.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          builtIn: false,
          parserMode: 'wide-csv',
          latencyUnit: 'ms',
          delimiter: 'auto',
          fileExtensions: ['.csv'],
          description: 'Custom CSV profile from config.yaml',
          mapping: { ...rawMap },
        };
      }
    }
  }

  // Apply rich `tool_profiles` definitions/overrides
  if (config.tool_profiles && typeof config.tool_profiles === 'object') {
    for (const [rawId, rawProf] of Object.entries(config.tool_profiles)) {
      const id = sanitizeProfileId(rawId);
      if (!id || !rawProf || typeof rawProf !== 'object') continue;
      const base = merged[id] || {
        id,
        name: id,
        builtIn: false,
        parserMode: 'wide-csv',
        latencyUnit: 'ms',
        delimiter: 'auto',
        fileExtensions: ['.csv'],
        description: '',
        mapping: {},
      };
      const parserMode = ['wide-csv', 'k6-csv', 'gatling-log'].includes(rawProf.parserMode)
        ? rawProf.parserMode
        : base.parserMode;
      const latencyUnit = rawProf.latencyUnit === 's' || rawProf.latencyUnit === 'ms'
        ? rawProf.latencyUnit
        : base.latencyUnit;
      const delimiter = ['auto', ',', '\t', ';'].includes(rawProf.delimiter)
        ? rawProf.delimiter
        : base.delimiter;
      merged[id] = {
        ...base,
        id,
        name: String(rawProf.name || base.name || id).trim(),
        builtIn: Boolean(BUILTIN_TOOL_PROFILES[id]),
        parserMode,
        latencyUnit,
        delimiter,
        fileExtensions: Array.isArray(rawProf.fileExtensions) && rawProf.fileExtensions.length > 0
          ? rawProf.fileExtensions.map((x) => String(x))
          : base.fileExtensions,
        description: String(rawProf.description ?? base.description ?? '').trim(),
        mapping: rawProf.mapping && typeof rawProf.mapping === 'object'
          ? { ...base.mapping, ...rawProf.mapping }
          : base.mapping,
      };
    }
  }

  return merged;
}

function splitLine(line, delim) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delim && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Inspect the first few lines of a sample file (.csv, .jtl, .tsv, .log) without
 * loading the entire file into memory, and auto-detect the matching tool profile.
 */
export function inspectSampleFile(filePath, profilesMap) {
  const fd = fs.openSync(filePath, 'r');
  let chunk = '';
  try {
    const buf = Buffer.alloc(32768);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    chunk = buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }

  const lines = chunk
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return {
      headers: [],
      sampleRows: [],
      detectedDelimiter: ',',
      detectedProfileId: 'jmeter',
      confidence: 'low',
    };
  }

  // Check Gatling simulation.log TSV signature (headerless RUN / USER / REQUEST lines)
  const isGatlingLog = lines
    .slice(0, 15)
    .some((l) => /^(RUN|USER|REQUEST|GROUP)\t/.test(l));
  if (isGatlingLog) {
    const reqLines = lines.filter((l) => l.startsWith('REQUEST\t')).slice(0, 4);
    const previewLines = reqLines.length > 0 ? reqLines : lines.slice(0, 4);
    const headers = ['recordType', 'group', 'requestName', 'startTimestamp', 'endTimestamp', 'status', 'errorMessage'];
    const sampleRows = previewLines.map((l) => {
      const cols = l.split('\t');
      const obj = {};
      headers.forEach((h, idx) => {
        obj[h] = cols[idx] ?? '';
      });
      return obj;
    });
    return {
      headers,
      sampleRows,
      detectedDelimiter: '\t',
      detectedProfileId: 'gatling',
      confidence: 'high',
    };
  }

  const first = lines[0];
  // Count delimiters outside double-quoted fields
  let tabCnt = 0;
  let semiCnt = 0;
  let commaCnt = 0;
  let inQ = false;
  for (let i = 0; i < first.length; i++) {
    const ch = first[i];
    if (ch === '"') {
      if (inQ && first[i + 1] === '"') i += 1;
      else inQ = !inQ;
    } else if (!inQ) {
      if (ch === '\t') tabCnt += 1;
      else if (ch === ';') semiCnt += 1;
      else if (ch === ',') commaCnt += 1;
    }
  }
  const detectedDelimiter =
    tabCnt >= commaCnt && tabCnt >= semiCnt && tabCnt > 0
      ? '\t'
      : semiCnt > commaCnt && semiCnt > 0
      ? ';'
      : ',';

  const rawHeaders = splitLine(first, detectedDelimiter).map((h, i) =>
    (i === 0 ? h.replace(/^\uFEFF/, '') : h).trim()
  );
  const indexedHeaders = rawHeaders
    .map((name, idx) => ({ name, idx }))
    .filter((h) => h.name.length > 0);
  const headers = indexedHeaders.map((h) => h.name);
  const sampleRows = lines.slice(1, 5).map((l) => {
    const vals = splitLine(l, detectedDelimiter);
    const row = {};
    indexedHeaders.forEach(({ name, idx }) => {
      row[name] = vals[idx] ?? '';
    });
    return row;
  });

  const detection = detectToolProfileFromHeaders(headers, profilesMap);
  return {
    headers,
    sampleRows,
    detectedDelimiter,
    detectedProfileId: detection.profileId,
    confidence: detection.confidence,
  };
}

export function detectToolProfileFromHeaders(headers, profilesMap = BUILTIN_TOOL_PROFILES) {
  const lowerSet = new Set(headers.map((h) => String(h || '').replace(/^\uFEFF/, '').trim().toLowerCase()));

  // Check custom (non-built-in) profiles first if all 3 required mapped fields match exactly
  let bestCustomId = null;
  let bestCustomHits = 0;
  for (const [id, prof] of Object.entries(profilesMap || {})) {
    if (prof?.builtIn) continue;
    const m = prof?.mapping || {};
    const reqMatched = ['timestamp', 'elapsed', 'label'].every(
      (k) => m[k] && lowerSet.has(String(m[k]).trim().toLowerCase())
    );
    if (!reqMatched) continue;
    const mapVals = Object.values(m).filter(Boolean);
    const hits = mapVals.reduce(
      (acc, v) => acc + (lowerSet.has(String(v).trim().toLowerCase()) ? 1 : 0),
      0
    );
    if (hits > bestCustomHits) {
      bestCustomHits = hits;
      bestCustomId = id;
    }
  }
  if (bestCustomId) {
    return { profileId: bestCustomId, confidence: 'high' };
  }

  // Strong built-in signature checks
  if (lowerSet.has('metric_name') && lowerSet.has('metric_value')) {
    return { profileId: 'k6', confidence: 'high' };
  }
  if (lowerSet.has('timestamp') && lowerSet.has('elapsed') && lowerSet.has('label')) {
    return { profileId: 'jmeter', confidence: 'high' };
  }
  if (lowerSet.has('user path') && lowerSet.has('response time') && lowerSet.has('element')) {
    return { profileId: 'neoload', confidence: 'high' };
  }
  if (lowerSet.has('transaction name') && lowerSet.has('response time')) {
    return { profileId: 'loadrunner', confidence: 'high' };
  }
  if (lowerSet.has('response_time') && (lowerSet.has('response_length') || lowerSet.has('status_code'))) {
    return { profileId: 'locust', confidence: 'high' };
  }

  // Score all configured profiles (including user custom profiles) by header overlap
  let bestId = 'jmeter';
  let bestScore = 0;
  for (const [id, prof] of Object.entries(profilesMap || {})) {
    const mapVals = Object.values(prof.mapping || {}).filter(Boolean);
    let hits = 0;
    for (const v of mapVals) {
      if (lowerSet.has(String(v).trim().toLowerCase())) hits += 1;
    }
    if (hits > bestScore) {
      bestScore = hits;
      bestId = id;
    }
  }
  return {
    profileId: bestId,
    confidence: bestScore >= 3 ? 'high' : bestScore >= 2 ? 'medium' : 'low',
  };
}
