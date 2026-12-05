/**
 * Native DuckDB CSV Ingestion Engine (`dashboard-api/ingest.js`)
 *
 * Shared by BOTH the Web UI upload endpoint (`POST /api/runs/register`) and the CLI (`register-cli.js`).
 * Uses DuckDB's native C++ `read_csv_auto(..., all_varchar=true)` reader to stream JMeter / NeoLoad
 * CSVs straight into `performance_history` without loading large files into Node.js V8 memory,
 * then builds 6 pre-aggregated `agg_*` summary tables for sub-200ms dashboard queries.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  inspectSampleFile,
  mergeToolProfiles,
  sanitizeProfileId,
} from './toolProfiles.js';

const HARDCODED_PARALLEL_EXCL = " AND LOWER(TRIM(CAST(label AS VARCHAR))) NOT LIKE '%bzm - parallel controller%'";

export function tryParseCsvFilename(filePathOrName) {
  const base = path.basename(filePathOrName);
  const stem = base.replace(/\.(csv|jtl|tsv|log)$/i, '');
  const parts = stem.split('_');
  if (parts.length < 4) return null;
  const project_name = parts[0].trim();
  const test_name = parts[1].trim();
  const app_name = parts[2].trim();
  const run_id = parts[3].trim();
  if (!project_name || !test_name || !app_name || !run_id) return null;
  return { basename: base, project_name, test_name, app_name, run_id };
}

export function parseCsvFilename(filePathOrName) {
  const parsed = tryParseCsvFilename(filePathOrName);
  if (!parsed) {
    const base = path.basename(filePathOrName);
    throw new Error(
      `Invalid filename '${base}'. Expected: <ProjectName>_<TestType>_<AppName>_<BuildId>_<Timestamp>.csv (or provide manual Run Metadata).`
    );
  }
  return parsed;
}

function sqlStr(val) {
  return `'${String(val ?? '').replace(/'/g, "''")}'`;
}

function qIdent(col) {
  return `"${String(col).replace(/"/g, '""')}"`;
}

async function queryAll(conn, sql) {
  const reader = await conn.runAndReadAll(sql);
  return reader.getRowObjects();
}

function toNum(v, fallback = 0) {
  if (v === null || v === undefined) return fallback;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function buildColumnLookup(headerCols, mapping) {
  const cleanKey = (s) => String(s || '').replace(/^\uFEFF/, '').trim().toLowerCase();
  const exact = new Set(headerCols);
  const lowerMap = new Map(headerCols.map((c) => [cleanKey(c), c]));
  return (canonicalField) => {
    const mapped = mapping?.[canonicalField];
    if (mapped && exact.has(mapped)) return mapped;
    if (mapped && lowerMap.has(cleanKey(mapped))) {
      return lowerMap.get(cleanKey(mapped));
    }
    if (exact.has(canonicalField)) return canonicalField;
    if (lowerMap.has(cleanKey(canonicalField))) {
      return lowerMap.get(cleanKey(canonicalField));
    }
    return null;
  };
}

/**
 * Ingest one or more JMeter/NeoLoad CSV files directly into Data/Performance_Vault.db
 * using DuckDB's native C++ read_csv_auto engine and rebuild the 6 agg_* summary tables.
 *
 * @param {object} opts
 * @param {Array<{ filePath: string, originalName?: string }>} opts.files
 * @param {string} [opts.toolType='jmeter']
 * @param {string} opts.dbPath
 * @param {object} [opts.config={}]
 */
export async function registerCsvFiles({
  files,
  toolType = 'jmeter',
  dbPath,
  config = {},
  labelFilterParam = '',
  replaceExisting = false,
  metadataOverride = null,
}) {
  const started = Date.now();
  const labelPrefix = String(labelFilterParam || '').trim();
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('No result files provided for registration.');
  }

  const profiles = mergeToolProfiles(config);
  const overrideProject = String(metadataOverride?.projectName || '').trim();
  const overrideTest = String(metadataOverride?.testName || '').trim();
  const overrideApp = String(metadataOverride?.appName || '').trim();
  const overrideRunId = String(metadataOverride?.runId || '').trim();

  // 1. Parse filenames (auto-filling from 5-segment convention, falling back to manual metadataOverride)
  const parsedFiles = files.map((f) => {
    const base = path.basename(f.originalName || f.filePath);
    const parsed = tryParseCsvFilename(base);
    const project_name = overrideProject || parsed?.project_name || String(config?.params?.project || '').trim();
    const test_name = overrideTest || parsed?.test_name || '';
    const app_name = overrideApp || parsed?.app_name || base.replace(/\.(csv|jtl|tsv|log)$/i, '');
    const run_id = overrideRunId || parsed?.run_id || '';
    if (!run_id || !test_name || !project_name) {
      throw new Error(
        `Filename '${base}' does not match <Project>_<TestType>_<AppName>_<BuildId>.csv — please provide Project, Test Type, App Name, and Build ID.`
      );
    }
    return { basename: base, project_name, test_name, app_name, run_id, filePath: f.filePath };
  });

  const uniqueRunIds = [...new Set(parsedFiles.map((p) => p.run_id))];
  if (uniqueRunIds.length > 1) {
    throw new Error(
      `Files have different BuildIds (${uniqueRunIds.join(', ')}). All files in one registration must share the same BuildId.`
    );
  }

  const runId = uniqueRunIds[0];
  const cfgProject = String(config?.params?.project || '').trim();
  const projectName = overrideProject || parsedFiles[0].project_name || cfgProject;
  const testName = overrideTest || parsedFiles[0].test_name;
  const uniqueApps = [...new Set(parsedFiles.map((p) => p.app_name))];

  // Resolve tool profile (supports 'auto' detection from first file)
  let resolvedToolId = sanitizeProfileId(toolType || config?.tool_type || 'jmeter');
  if (!resolvedToolId || resolvedToolId === 'auto') {
    const detected = inspectSampleFile(parsedFiles[0].filePath, profiles);
    resolvedToolId = detected.detectedProfileId || 'jmeter';
  }
  const profile = profiles[resolvedToolId] || profiles.jmeter;
  const mapping = profile.mapping || {};
  const parserMode = profile.parserMode || 'wide-csv';
  const latencyScale = profile.latencyUnit === 's' ? 1000.0 : 1.0;
  const delimClause =
    profile.delimiter && profile.delimiter !== 'auto'
      ? `, delim=${sqlStr(profile.delimiter)}`
      : '';

  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const instance = await DuckDBInstance.create(dbPath);
  const conn = await instance.connect();
  let transactionOpen = false;
  try {
    await conn.run('BEGIN TRANSACTION');
    transactionOpen = true;

    // 2. Ensure canonical performance_history table exists
    await conn.run(`
      CREATE TABLE IF NOT EXISTS performance_history (
        sequence_num DOUBLE,
        run_id VARCHAR,
        project_name VARCHAR,
        test_name VARCHAR,
        app_name VARCHAR,
        csv_filename VARCHAR,
        timestamp TIMESTAMP,
        elapsed DOUBLE,
        label VARCHAR,
        responseCode DOUBLE,
        responseMessage VARCHAR,
        threadName VARCHAR,
        dataType VARCHAR,
        success BOOLEAN,
        failureMessage VARCHAR,
        bytes DOUBLE,
        sentBytes DOUBLE,
        grpThreads DOUBLE,
        allThreads DOUBLE,
        URL VARCHAR,
        Latency DOUBLE,
        IdleTime DOUBLE,
        Connect DOUBLE,
        upload_time TIMESTAMP,
        thread_group VARCHAR,
        user_index INTEGER,
        tool_type VARCHAR
      )
    `);
    await conn.run(`ALTER TABLE performance_history ADD COLUMN IF NOT EXISTS tool_type VARCHAR`);

    // 3. Duplicate Run ID check
    const dupRows = await queryAll(
      conn,
      `SELECT COUNT(*) AS cnt FROM performance_history WHERE CAST(run_id AS VARCHAR) = ${sqlStr(runId)}`
    );
    const existingRunCount = dupRows.length > 0 ? toNum(dupRows[0].cnt, 0) : 0;
    if (existingRunCount > 0 && !replaceExisting) {
      throw new Error(
        `Run ID '${runId}' already exists in performance_history. Delete the existing run in Settings → Manage Runs or use a new BuildId.`
      );
    }
    if (existingRunCount > 0) {
      const existingTables = (await queryAll(conn, 'SHOW TABLES')).map((r) => String(r.name));
      const tablesToReplace = [
        'performance_history',
        'performance_history_jmeter',
        'performance_history_neoload',
        'agg_run_summary',
        'agg_timeseries',
        'agg_app_summary',
        'agg_scenario_summary',
        'agg_endpoint_summary',
        'agg_error_details',
      ];
      for (const table of tablesToReplace) {
        if (existingTables.includes(table)) {
          await conn.run(`DELETE FROM ${qIdent(table)} WHERE CAST(run_id AS VARCHAR) = ${sqlStr(runId)}`);
        }
      }
      if (existingTables.includes('ai_summaries')) {
        await conn.run(
          `DELETE FROM ai_summaries WHERE run_id = ${sqlStr(runId)} OR run_id LIKE ${sqlStr(`%-${runId}`)} OR baseline_run_id = ${sqlStr(runId)} OR baseline_run_id LIKE ${sqlStr(`%-${runId}`)}`
        );
      }
    }

    // 4. Auto-increment sequence_num
    const seqRows = await queryAll(conn, `SELECT COALESCE(MAX(sequence_num), 0) AS max_seq FROM performance_history`);
    const sequenceNum = (seqRows.length > 0 ? toNum(seqRows[0].max_seq, 0) : 0) + 1;

    // 5. Ingest each file natively via DuckDB (wide-csv | k6-csv | gatling-log)
    let filteredSamples = 0;
    for (const pf of parsedFiles) {
      const normalizedPath = pf.filePath.replace(/\\/g, '/');

      // --- PARSER MODE A: Gatling simulation.log (headerless TSV) ---
      if (parserMode === 'gatling-log') {
        const inspect = inspectSampleFile(pf.filePath, profiles);
        if (inspect.detectedProfileId === 'gatling' && inspect.detectedDelimiter === '\t') {
          const tsvExpr = `read_csv_auto(${sqlStr(normalizedPath)}, delim='\\t', header=false, all_varchar=true, ignore_errors=true, null_padding=true)`;
          const labelFilterSql = labelPrefix
            ? ` AND starts_with(CAST(column2 AS VARCHAR), ${sqlStr(labelPrefix)})`
            : '';
          const matchRows = await queryAll(
            conn,
            `SELECT COUNT(*) AS cnt FROM ${tsvExpr} WHERE UPPER(TRIM(COALESCE(column0, ''))) = 'REQUEST'${labelFilterSql}`
          );
          const matchCnt = matchRows.length > 0 ? toNum(matchRows[0].cnt, 0) : 0;
          filteredSamples += matchCnt;
          if (matchCnt === 0) continue;

          await conn.run(`
            INSERT INTO performance_history (
              sequence_num, run_id, project_name, test_name, app_name, csv_filename,
              timestamp, elapsed, label, responseCode, responseMessage, threadName,
              dataType, success, failureMessage, bytes, sentBytes, grpThreads, allThreads,
              URL, Latency, IdleTime, Connect, upload_time, thread_group, user_index, tool_type
            )
            SELECT
              ${sequenceNum}::DOUBLE AS sequence_num,
              ${sqlStr(runId)} AS run_id,
              ${sqlStr(projectName)} AS project_name,
              ${sqlStr(testName)} AS test_name,
              ${sqlStr(pf.app_name)} AS app_name,
              ${sqlStr(pf.basename)} AS csv_filename,
              to_timestamp(COALESCE(TRY_CAST(column3 AS DOUBLE), 0.0) / 1000.0) AS timestamp,
              GREATEST(COALESCE(TRY_CAST(column4 AS DOUBLE), 0.0) - COALESCE(TRY_CAST(column3 AS DOUBLE), 0.0), 0.0) AS elapsed,
              COALESCE(NULLIF(TRIM(column2), ''), 'Unknown') AS label,
              CASE WHEN UPPER(TRIM(COALESCE(column5, 'OK'))) = 'OK' THEN 200.0 ELSE 500.0 END AS responseCode,
              COALESCE(NULLIF(TRIM(column5), ''), 'OK') AS responseMessage,
              COALESCE(NULLIF(TRIM(column1), ''), 'Gatling') AS threadName,
              'text' AS dataType,
              UPPER(TRIM(COALESCE(column5, 'OK'))) = 'OK' AS success,
              NULLIF(TRIM(column6), '') AS failureMessage,
              0.0 AS bytes,
              0.0 AS sentBytes,
              NULL::DOUBLE AS grpThreads,
              NULL::DOUBLE AS allThreads,
              NULL::VARCHAR AS URL,
              GREATEST(COALESCE(TRY_CAST(column4 AS DOUBLE), 0.0) - COALESCE(TRY_CAST(column3 AS DOUBLE), 0.0), 0.0) AS Latency,
              0.0 AS IdleTime,
              0.0 AS Connect,
              CURRENT_TIMESTAMP AS upload_time,
              COALESCE(NULLIF(TRIM(column1), ''), 'Gatling') AS thread_group,
              NULL::INTEGER AS user_index,
              ${sqlStr(resolvedToolId)} AS tool_type
            FROM ${tsvExpr}
            WHERE UPPER(TRIM(COALESCE(column0, ''))) = 'REQUEST'${labelFilterSql}
          `);
          continue;
        }
      }

      // --- PARSER MODE B: Grafana k6 Long-Format CSV (`metric_name`, `metric_value`) ---
      if (parserMode === 'k6-csv') {
        const csvReadExpr = `read_csv_auto(${sqlStr(normalizedPath)}, header=true, all_varchar=true, ignore_errors=true, null_padding=true)`;
        const descRows = await queryAll(conn, `DESCRIBE SELECT * FROM ${csvReadExpr}`);
        const headerCols = descRows.map((r) => String(r.column_name));
        const colOf = buildColumnLookup(headerCols, mapping);
        const mnCol = colOf('metric_name') || (headerCols.includes('metric_name') ? 'metric_name' : null);
        const mvCol = colOf('elapsed') || (headerCols.includes('metric_value') ? 'metric_value' : null);
        const tsCol = colOf('timestamp') || (headerCols.includes('timestamp') ? 'timestamp' : null);
        if (mnCol && mvCol && tsCol) {
          const nameCol = colOf('label') || (headerCols.includes('name') ? 'name' : null);
          const urlCol = colOf('URL') || (headerCols.includes('url') ? 'url' : null);
          const scenCol = colOf('userPath') || (headerCols.includes('scenario') ? 'scenario' : null);
          const grpCol = headerCols.includes('group') ? 'group' : null;
          const statusCol = colOf('responseCode') || (headerCols.includes('status') ? 'status' : null);
          const expCol = colOf('success') || (headerCols.includes('expected_response') ? 'expected_response' : null);
          const errCol = colOf('failureMessage') || (headerCols.includes('error') ? 'error' : null);

          const buildK6LabelExpr = (pfx = '') =>
            nameCol && urlCol
              ? `COALESCE(NULLIF(TRIM(${pfx}${qIdent(nameCol)}), ''), NULLIF(TRIM(${pfx}${qIdent(urlCol)}), ''), 'Unknown')`
              : nameCol
              ? `COALESCE(NULLIF(TRIM(${pfx}${qIdent(nameCol)}), ''), 'Unknown')`
              : urlCol
              ? `COALESCE(NULLIF(TRIM(${pfx}${qIdent(urlCol)}), ''), 'Unknown')`
              : "'Unknown'";
          const buildK6ScenExpr = (pfx = '') =>
            scenCol && grpCol
              ? `COALESCE(NULLIF(TRIM(${pfx}${qIdent(scenCol)}), ''), NULLIF(TRIM(${pfx}${qIdent(grpCol)}), ''), 'default')`
              : scenCol
              ? `COALESCE(NULLIF(TRIM(${pfx}${qIdent(scenCol)}), ''), 'default')`
              : grpCol
              ? `COALESCE(NULLIF(TRIM(${pfx}${qIdent(grpCol)}), ''), 'default')`
              : "'default'";
          const buildK6SuccExpr = (pfx = '') =>
            expCol
              ? `LOWER(TRIM(COALESCE(${pfx}${qIdent(expCol)}, 'true'))) IN ('true', '1', 'yes', 'ok')`
              : errCol
              ? `(NULLIF(TRIM(COALESCE(${pfx}${qIdent(errCol)}, '')), '') IS NULL)`
              : 'TRUE';
          const k6TsSecExpr = (pfx = '') =>
            `CAST(FLOOR(CASE WHEN TRY_CAST(${pfx}${qIdent(tsCol)} AS DOUBLE) > 100000000000 THEN TRY_CAST(${pfx}${qIdent(tsCol)} AS DOUBLE) / 1000.0 ELSE TRY_CAST(${pfx}${qIdent(tsCol)} AS DOUBLE) END) AS BIGINT)`;

          const labelFilterSql = labelPrefix
            ? ` AND starts_with(CAST(${buildK6LabelExpr('')} AS VARCHAR), ${sqlStr(labelPrefix)})`
            : '';
          const labelFilterSqlR = labelPrefix
            ? ` AND starts_with(CAST(${buildK6LabelExpr('r.')} AS VARCHAR), ${sqlStr(labelPrefix)})`
            : '';

          const matchRows = await queryAll(
            conn,
            `SELECT COUNT(*) AS cnt FROM ${csvReadExpr} WHERE LOWER(TRIM(${qIdent(mnCol)})) = 'http_req_duration'${labelFilterSql}`
          );
          const matchCnt = matchRows.length > 0 ? toNum(matchRows[0].cnt, 0) : 0;
          filteredSamples += matchCnt;
          if (matchCnt === 0) continue;

          const rLabelExpr = buildK6LabelExpr('r.');
          const rScenExpr = buildK6ScenExpr('r.');
          const rSuccExpr = buildK6SuccExpr('r.');

          await conn.run(`
            WITH raw_k6 AS (
              SELECT * FROM ${csvReadExpr}
            ),
            vus_sec AS (
              SELECT
                ${k6TsSecExpr('')} AS ts_sec,
                MAX(TRY_CAST(${qIdent(mvCol)} AS DOUBLE)) AS vus_val
              FROM raw_k6
              WHERE LOWER(TRIM(${qIdent(mnCol)})) = 'vus'
              GROUP BY 1
            )
            INSERT INTO performance_history (
              sequence_num, run_id, project_name, test_name, app_name, csv_filename,
              timestamp, elapsed, label, responseCode, responseMessage, threadName,
              dataType, success, failureMessage, bytes, sentBytes, grpThreads, allThreads,
              URL, Latency, IdleTime, Connect, upload_time, thread_group, user_index, tool_type
            )
            SELECT
              ${sequenceNum}::DOUBLE AS sequence_num,
              ${sqlStr(runId)} AS run_id,
              ${sqlStr(projectName)} AS project_name,
              ${sqlStr(testName)} AS test_name,
              ${sqlStr(pf.app_name)} AS app_name,
              ${sqlStr(pf.basename)} AS csv_filename,
              CASE
                WHEN TRY_CAST(r.${qIdent(tsCol)} AS DOUBLE) > 100000000000
                  THEN to_timestamp(TRY_CAST(r.${qIdent(tsCol)} AS DOUBLE) / 1000.0)
                ELSE to_timestamp(COALESCE(TRY_CAST(r.${qIdent(tsCol)} AS DOUBLE), 0.0))
              END AS timestamp,
              COALESCE(TRY_CAST(r.${qIdent(mvCol)} AS DOUBLE), 0.0) * ${latencyScale} AS elapsed,
              ${rLabelExpr} AS label,
              ${statusCol ? `TRY_CAST(REGEXP_REPLACE(TRIM(COALESCE(r.${qIdent(statusCol)}, '')), '\\.0$', '') AS DOUBLE)` : `CASE WHEN ${rSuccExpr} THEN 200.0 ELSE 500.0 END`} AS responseCode,
              CASE WHEN ${rSuccExpr} THEN 'OK' ELSE 'KO' END AS responseMessage,
              ${rScenExpr} AS threadName,
              'text' AS dataType,
              ${rSuccExpr} AS success,
              ${errCol ? `NULLIF(TRIM(r.${qIdent(errCol)}), '')` : 'NULL::VARCHAR'} AS failureMessage,
              0.0 AS bytes,
              0.0 AS sentBytes,
              NULL::DOUBLE AS grpThreads,
              v.vus_val AS allThreads,
              ${urlCol ? `NULLIF(TRIM(r.${qIdent(urlCol)}), '')` : 'NULL::VARCHAR'} AS URL,
              COALESCE(TRY_CAST(r.${qIdent(mvCol)} AS DOUBLE), 0.0) * ${latencyScale} AS Latency,
              0.0 AS IdleTime,
              0.0 AS Connect,
              CURRENT_TIMESTAMP AS upload_time,
              ${rScenExpr} AS thread_group,
              NULL::INTEGER AS user_index,
              ${sqlStr(resolvedToolId)} AS tool_type
            FROM raw_k6 r
            LEFT JOIN vus_sec v ON ${k6TsSecExpr('r.')} = v.ts_sec
            WHERE LOWER(TRIM(r.${qIdent(mnCol)})) = 'http_req_duration'${labelFilterSqlR}
          `);
          continue;
        }
      }

      // --- PARSER MODE C: Standard Wide CSV (JMeter, NeoLoad, LoadRunner, Locust, Custom) ---
      const csvReadExpr = `read_csv_auto(${sqlStr(normalizedPath)}, header=true, all_varchar=true, ignore_errors=true, null_padding=true${delimClause})`;
      const descRows = await queryAll(conn, `DESCRIBE SELECT * FROM ${csvReadExpr}`);
      const headerCols = descRows.map((r) => String(r.column_name));
      const colOf = buildColumnLookup(headerCols, mapping);

      const tsCol = colOf('timestamp');
      const elapsedCol = colOf('elapsed');
      const labelCol = colOf('label');
      const rcCol = colOf('responseCode');
      const rmCol = colOf('responseMessage');
      const tnCol = colOf('threadName');
      const upCol = colOf('userPath');
      const dtCol = colOf('dataType');
      const succCol = colOf('success');
      const fmCol = colOf('failureMessage');
      const bytesCol = colOf('bytes');
      const sentBytesCol = colOf('sentBytes');
      const grpCol = colOf('grpThreads');
      const allCol = colOf('allThreads');
      const urlCol = colOf('URL');
      const latCol = colOf('Latency');
      const idleCol = colOf('IdleTime');
      const connCol = colOf('Connect');

      if (labelPrefix && !labelCol) {
        throw new Error(`Cannot apply labelFilterParam '${labelPrefix}': CSV '${pf.basename}' has no label column.`);
      }
      const labelFilterSql = labelPrefix
        ? ` WHERE starts_with(CAST(${qIdent(labelCol)} AS VARCHAR), ${sqlStr(labelPrefix)})`
        : '';
      const matchingRows = await queryAll(conn, `SELECT COUNT(*) AS cnt FROM ${csvReadExpr}${labelFilterSql}`);
      const matchingCount = matchingRows.length > 0 ? toNum(matchingRows[0].cnt, 0) : 0;
      filteredSamples += matchingCount;
      if (matchingCount === 0) continue;

      // Timestamp SQL expression: supports epoch ms (>1e11), epoch s, or ISO/standard datetime strings
      const tsExpr = tsCol
        ? `CASE
            WHEN TRY_CAST(${qIdent(tsCol)} AS DOUBLE) IS NOT NULL THEN
              CASE
                WHEN TRY_CAST(${qIdent(tsCol)} AS DOUBLE) > 100000000000
                  THEN to_timestamp(TRY_CAST(${qIdent(tsCol)} AS DOUBLE) / 1000.0)
                ELSE to_timestamp(TRY_CAST(${qIdent(tsCol)} AS DOUBLE))
              END
            ELSE COALESCE(
              TRY_CAST(${qIdent(tsCol)} AS TIMESTAMP),
              TRY_STRPTIME(${qIdent(tsCol)}, '%Y-%m-%d %H:%M:%S.%g'),
              TRY_STRPTIME(${qIdent(tsCol)}, '%Y-%m-%d %H:%M:%S'),
              TRY_STRPTIME(${qIdent(tsCol)}, '%d/%m/%Y %H:%M:%S.%g'),
              TRY_STRPTIME(${qIdent(tsCol)}, '%d/%m/%Y %H:%M:%S'),
              TRY_STRPTIME(${qIdent(tsCol)}, '%m/%d/%Y %H:%M:%S.%g'),
              TRY_STRPTIME(${qIdent(tsCol)}, '%m/%d/%Y %H:%M:%S'),
              CURRENT_TIMESTAMP
            )
          END`
        : 'CURRENT_TIMESTAMP';

      const succExpr = succCol
        ? `LOWER(TRIM(COALESCE(${qIdent(succCol)}, 'true'))) IN ('true', 'yes', '1', 'pass', 'ok')`
        : 'TRUE';

      const elapsedExpr = elapsedCol
        ? `(COALESCE(TRY_CAST(${qIdent(elapsedCol)} AS DOUBLE), 0.0) * ${latencyScale})`
        : '0.0';
      const labelExpr = labelCol ? `COALESCE(NULLIF(TRIM(${qIdent(labelCol)}), ''), 'Unknown')` : "'Unknown'";

      const rcExpr = rcCol
        ? `TRY_CAST(REGEXP_REPLACE(TRIM(COALESCE(${qIdent(rcCol)}, '')), '\\.0$', '') AS DOUBLE)`
        : `CASE WHEN ${succExpr} THEN 200.0 ELSE 500.0 END`;
      const rmExpr = rmCol
        ? `COALESCE(NULLIF(TRIM(${qIdent(rmCol)}), ''), CASE WHEN ${succExpr} THEN 'OK' ELSE 'KO' END)`
        : `CASE WHEN ${succExpr} THEN 'OK' ELSE 'KO' END`;

      const tgExpr = tnCol
        ? `COALESCE(NULLIF(TRIM(REGEXP_REPLACE(COALESCE(${qIdent(tnCol)}, ''), '\\s+\\d+-\\d+$', '')), ''), ${upCol ? `NULLIF(TRIM(${qIdent(upCol)}), '')` : "'Thread Group'"}, 'Thread Group')`
        : upCol
        ? `COALESCE(NULLIF(TRIM(${qIdent(upCol)}), ''), 'Thread Group')`
        : "'Thread Group'";

      const tnExpr = tnCol
        ? `COALESCE(NULLIF(TRIM(${qIdent(tnCol)}), ''), CONCAT(${tgExpr}, ' 1-1'))`
        : `CONCAT(${tgExpr}, ' 1-1')`;

      const userIdxExpr = `TRY_CAST(REGEXP_EXTRACT(${tnExpr}, '(\\d+)$', 1) AS INTEGER)`;

      await conn.run(`
        INSERT INTO performance_history (
          sequence_num, run_id, project_name, test_name, app_name, csv_filename,
          timestamp, elapsed, label, responseCode, responseMessage, threadName,
          dataType, success, failureMessage, bytes, sentBytes, grpThreads, allThreads,
          URL, Latency, IdleTime, Connect, upload_time, thread_group, user_index, tool_type
        )
        SELECT
          ${sequenceNum}::DOUBLE AS sequence_num,
          ${sqlStr(runId)} AS run_id,
          ${sqlStr(projectName)} AS project_name,
          ${sqlStr(testName)} AS test_name,
          ${sqlStr(pf.app_name)} AS app_name,
          ${sqlStr(pf.basename)} AS csv_filename,
          ${tsExpr} AS timestamp,
          ${elapsedExpr} AS elapsed,
          ${labelExpr} AS label,
          ${rcExpr} AS responseCode,
          ${rmExpr} AS responseMessage,
          ${tnExpr} AS threadName,
          ${dtCol ? `COALESCE(${qIdent(dtCol)}, 'text')` : "'text'"} AS dataType,
          ${succExpr} AS success,
          ${fmCol ? `NULLIF(TRIM(${qIdent(fmCol)}), '')` : 'NULL::VARCHAR'} AS failureMessage,
          ${bytesCol ? `COALESCE(TRY_CAST(${qIdent(bytesCol)} AS DOUBLE), 0.0)` : '0.0'} AS bytes,
          ${sentBytesCol ? `COALESCE(TRY_CAST(${qIdent(sentBytesCol)} AS DOUBLE), 0.0)` : '0.0'} AS sentBytes,
          ${grpCol ? `TRY_CAST(${qIdent(grpCol)} AS DOUBLE)` : 'NULL::DOUBLE'} AS grpThreads,
          ${allCol ? `TRY_CAST(${qIdent(allCol)} AS DOUBLE)` : 'NULL::DOUBLE'} AS allThreads,
          ${urlCol ? `NULLIF(TRIM(${qIdent(urlCol)}), '')` : 'NULL::VARCHAR'} AS URL,
          ${latCol ? `(COALESCE(TRY_CAST(${qIdent(latCol)} AS DOUBLE), 0.0) * ${latencyScale})` : elapsedExpr} AS Latency,
          ${idleCol ? `(COALESCE(TRY_CAST(${qIdent(idleCol)} AS DOUBLE), 0.0) * ${latencyScale})` : '0.0'} AS IdleTime,
          ${connCol ? `(COALESCE(TRY_CAST(${qIdent(connCol)} AS DOUBLE), 0.0) * ${latencyScale})` : '0.0'} AS Connect,
          CURRENT_TIMESTAMP AS upload_time,
          ${tgExpr} AS thread_group,
          ${userIdxExpr} AS user_index,
          ${sqlStr(resolvedToolId)} AS tool_type
        FROM ${csvReadExpr}${labelFilterSql}
      `);
    }
    if (filteredSamples === 0) {
      throw new Error(
        labelPrefix
          ? `No CSV rows have labels starting with '${labelPrefix}'. Existing run '${runId}' was not replaced.`
          : `No CSV rows were found for run '${runId}'.`
      );
    }

    // 6. Build the 6 pre-aggregated summary tables (matching dashboard-api fast-path schema)
    const ridEsc = runId.replace(/'/g, "''");
    const isPassSql = "LOWER(TRIM(CAST(success AS VARCHAR))) IN ('true', 'yes', '1')";
    const appSql = "COALESCE(NULLIF(TRIM(CAST(app_name AS VARCHAR)), ''), 'DefaultApp')";
    const scenSql = "COALESCE(NULLIF(TRIM(REGEXP_REPLACE(CAST(thread_group AS VARCHAR), '\\s+\\d+-\\d+$', '')), ''), 'Default Scenario')";
    const vuSql = "GREATEST(COALESCE(MAX(TRY_CAST(allThreads AS INTEGER)), 0), COUNT(DISTINCT CONCAT(thread_group, '|', threadName)))";

    const durRows = await queryAll(
      conn,
      `SELECT GREATEST(date_diff('milliseconds', MIN(timestamp), MAX(timestamp)) / 1000.0, 1.0) AS dur_secs
       FROM performance_history WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'`
    );
    const durSecs = durRows.length > 0 ? Math.max(toNum(durRows[0].dur_secs, 1), 1) : 1;
    const bucketSecs = durSecs <= 180 ? 5 : durSecs <= 600 ? 15 : durSecs <= 1800 ? 30 : 60;

    await conn.run(`CREATE TABLE IF NOT EXISTS agg_run_summary (
      run_id VARCHAR, sequence_num INTEGER, project_name VARCHAR, test_name VARCHAR,
      start_time TIMESTAMP, end_time TIMESTAMP, duration_secs DOUBLE, bucket_secs INTEGER,
      peak_vus INTEGER, total_samples BIGINT, passed_samples BIGINT, failed_samples BIGINT,
      avg_rt DOUBLE, p90_rt DOUBLE, p95_rt DOUBLE, p99_rt DOUBLE, tool_type VARCHAR
    )`);
    await conn.run(`ALTER TABLE agg_run_summary ADD COLUMN IF NOT EXISTS tool_type VARCHAR`);
    await conn.run(`DELETE FROM agg_run_summary WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO agg_run_summary (
        run_id, sequence_num, project_name, test_name, start_time, end_time,
        duration_secs, bucket_secs, peak_vus, total_samples, passed_samples, failed_samples,
        avg_rt, p90_rt, p95_rt, p99_rt, tool_type
      )
      SELECT
        CAST(run_id AS VARCHAR), CAST(MAX(sequence_num) AS INTEGER), FIRST(project_name), FIRST(test_name),
        MIN(timestamp), MAX(timestamp),
        GREATEST(date_diff('milliseconds', MIN(timestamp), MAX(timestamp)) / 1000.0, 1.0),
        ${bucketSecs},
        CAST(${vuSql} AS INTEGER),
        COUNT(*),
        SUM(CASE WHEN ${isPassSql} THEN 1 ELSE 0 END),
        SUM(CASE WHEN NOT (${isPassSql}) THEN 1 ELSE 0 END),
        ROUND(AVG(elapsed), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.90), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.95), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.99), 1),
        COALESCE(MAX(NULLIF(TRIM(tool_type), '')), ${sqlStr(resolvedToolId)})
      FROM performance_history
      WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'${HARDCODED_PARALLEL_EXCL}
      GROUP BY run_id
    `);

    await conn.run(`CREATE TABLE IF NOT EXISTS agg_timeseries (
      run_id VARCHAR, bucket_ts TIMESTAMP, active_vus INTEGER, samples BIGINT, errors BIGINT,
      avg_ms DOUBLE, p90_ms DOUBLE, p95_ms DOUBLE, p99_ms DOUBLE
    )`);
    await conn.run(`DELETE FROM agg_timeseries WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO agg_timeseries
      SELECT
        '${ridEsc}',
        to_timestamp(FLOOR(epoch(timestamp) / ${bucketSecs}) * ${bucketSecs}) AS bucket_ts,
        CAST(${vuSql} AS INTEGER),
        COUNT(*),
        SUM(CASE WHEN NOT (${isPassSql}) THEN 1 ELSE 0 END),
        ROUND(AVG(elapsed), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.90), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.95), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.99), 1)
      FROM performance_history
      WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'${HARDCODED_PARALLEL_EXCL}
      GROUP BY 2
      ORDER BY 2 ASC
    `);

    await conn.run(`CREATE TABLE IF NOT EXISTS agg_app_summary (
      run_id VARCHAR, app_name VARCHAR, samples BIGINT, peak_vus INTEGER,
      avg_ms DOUBLE, p90_ms DOUBLE, p95_ms DOUBLE, p99_ms DOUBLE, errors BIGINT
    )`);
    await conn.run(`DELETE FROM agg_app_summary WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO agg_app_summary
      SELECT
        '${ridEsc}', ${appSql} AS app_name, COUNT(*), CAST(${vuSql} AS INTEGER),
        ROUND(AVG(elapsed), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.90), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.95), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.99), 1),
        SUM(CASE WHEN NOT (${isPassSql}) THEN 1 ELSE 0 END)
      FROM performance_history
      WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'${HARDCODED_PARALLEL_EXCL}
      GROUP BY 2
    `);

    await conn.run(`CREATE TABLE IF NOT EXISTS agg_scenario_summary (
      run_id VARCHAR, app_name VARCHAR, scenario_name VARCHAR, samples BIGINT,
      avg_ms DOUBLE, p90_ms DOUBLE, p95_ms DOUBLE, p99_ms DOUBLE, errors BIGINT
    )`);
    await conn.run(`DELETE FROM agg_scenario_summary WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO agg_scenario_summary
      SELECT
        '${ridEsc}', ${appSql} AS app_name, ${scenSql} AS scenario_name, COUNT(*),
        ROUND(AVG(elapsed), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.90), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.95), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.99), 1),
        SUM(CASE WHEN NOT (${isPassSql}) THEN 1 ELSE 0 END)
      FROM performance_history
      WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'${HARDCODED_PARALLEL_EXCL}
      GROUP BY 2, 3
    `);

    await conn.run(`CREATE TABLE IF NOT EXISTS agg_endpoint_summary (
      run_id VARCHAR, app_name VARCHAR, scenario_name VARCHAR, endpoint VARCHAR, samples BIGINT,
      avg_ms DOUBLE, p90_ms DOUBLE, p95_ms DOUBLE, p99_ms DOUBLE, max_ms DOUBLE, errors BIGINT
    )`);
    await conn.run(`DELETE FROM agg_endpoint_summary WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO agg_endpoint_summary
      SELECT
        '${ridEsc}', ${appSql} AS app_name, ${scenSql} AS scenario_name, CAST(label AS VARCHAR) AS endpoint, COUNT(*),
        ROUND(AVG(elapsed), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.90), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.95), 1),
        ROUND(QUANTILE_CONT(elapsed, 0.99), 1),
        ROUND(MAX(elapsed), 1),
        SUM(CASE WHEN NOT (${isPassSql}) THEN 1 ELSE 0 END)
      FROM performance_history
      WHERE CAST(run_id AS VARCHAR) = '${ridEsc}'${HARDCODED_PARALLEL_EXCL}
      GROUP BY 2, 3, 4
    `);

    await conn.run(`CREATE TABLE IF NOT EXISTS agg_error_details (
      run_id VARCHAR, app_name VARCHAR, scenario_name VARCHAR, endpoint VARCHAR,
      url VARCHAR, response_code VARCHAR, response_message VARCHAR, failure_message VARCHAR,
      error_count BIGINT
    )`);
    await conn.run(`DELETE FROM agg_error_details WHERE run_id = '${ridEsc}'`);
    await conn.run(`
      INSERT INTO agg_error_details
      SELECT
        '${ridEsc}', ${appSql} AS app_name, ${scenSql} AS scenario_name, CAST(label AS VARCHAR) AS endpoint,
        CAST(URL AS VARCHAR),
        REGEXP_REPLACE(CAST(responseCode AS VARCHAR), '\\.0$', ''),
        COALESCE(NULLIF(TRIM(CAST(responseMessage AS VARCHAR)), ''), 'No error message recorded'),
        CAST(failureMessage AS VARCHAR),
        COUNT(*)
      FROM performance_history
      WHERE CAST(run_id AS VARCHAR) = '${ridEsc}' AND NOT (${isPassSql})${HARDCODED_PARALLEL_EXCL}
      GROUP BY 2, 3, 4, 5, 6, 7, 8
    `);

    const summaryRows = await queryAll(
      conn,
      `SELECT total_samples, peak_vus, p95_rt FROM agg_run_summary WHERE run_id = '${ridEsc}' LIMIT 1`
    );
    const totalSamples = summaryRows.length > 0 ? toNum(summaryRows[0].total_samples, 0) : 0;
    const peakVUs = summaryRows.length > 0 ? toNum(summaryRows[0].peak_vus, 0) : 0;
    const p95Rt = summaryRows.length > 0 ? toNum(summaryRows[0].p95_rt, 0) : 0;

    await conn.run('COMMIT');
    transactionOpen = false;
    await conn.run('CHECKPOINT;');
    return {
      ok: true,
      runId,
      toolType: resolvedToolId,
      sequenceNum,
      projectName,
      testName,
      appCount: uniqueApps.length,
      fileCount: parsedFiles.length,
      totalSamples,
      peakVUs,
      p95Rt,
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    if (transactionOpen) {
      await conn.run('ROLLBACK');
      transactionOpen = false;
    }
    throw error;
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}
