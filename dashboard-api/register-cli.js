/**
 * Standalone Node.js CLI for Multi-Tool Result Registration (`dashboard-api/register-cli.js`)
 *
 * Invoked by `register.ps1` or CI/CD pipelines:
 *   node dashboard-api/register-cli.js --folder="C:\path\to\results" [--tool=auto|jmeter|neoload|k6|loadrunner|gatling|locust|<custom>]
 *     [--projectName=Shop] [--testName=PeakLoad] [--appName=API] [--runId=10010] [--db="..."]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { registerCsvFiles } from './ingest.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SUPPORTED_EXT_RE = /\.(csv|jtl|tsv|log)$/i;

function parseArgs(argv) {
  const out = {
    folder: '',
    tool: '',
    db: '',
    labelFilterParam: '',
    replaceExisting: false,
    projectName: '',
    testName: '',
    appName: '',
    runId: '',
  };
  for (const arg of argv) {
    if (arg.startsWith('--folder=')) out.folder = arg.slice('--folder='.length).replace(/^"|"$/g, '');
    else if (arg.startsWith('--rawResultsFolder=')) out.folder = arg.slice('--rawResultsFolder='.length).replace(/^"|"$/g, '');
    else if (arg.startsWith('--tool=')) out.tool = arg.slice('--tool='.length).trim().toLowerCase();
    else if (arg.startsWith('--active_tool=')) out.tool = arg.slice('--active_tool='.length).trim().toLowerCase();
    else if (arg.startsWith('--db=')) out.db = arg.slice('--db='.length).replace(/^"|"$/g, '');
    else if (arg.startsWith('--labelFilterParam=')) out.labelFilterParam = arg.slice('--labelFilterParam='.length).replace(/^"|"$/g, '');
    else if (arg.startsWith('--projectName=')) out.projectName = arg.slice('--projectName='.length).replace(/^"|"$/g, '').trim();
    else if (arg.startsWith('--testName=')) out.testName = arg.slice('--testName='.length).replace(/^"|"$/g, '').trim();
    else if (arg.startsWith('--appName=')) out.appName = arg.slice('--appName='.length).replace(/^"|"$/g, '').trim();
    else if (arg.startsWith('--runId=')) out.runId = arg.slice('--runId='.length).replace(/^"|"$/g, '').trim();
    else if (arg === '--replaceExisting') out.replaceExisting = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.folder || !fs.existsSync(args.folder)) {
    console.error(`ERROR: --folder must be an existing directory or result file (.csv, .jtl, .tsv, .log). Got: '${args.folder}'`);
    process.exit(1);
  }

  const stat = fs.statSync(args.folder);
  let files = [];
  if (stat.isFile()) {
    if (!SUPPORTED_EXT_RE.test(args.folder)) {
      console.error(`ERROR: File must be .csv, .jtl, .tsv, or .log. Got: '${args.folder}'`);
      process.exit(1);
    }
    files = [{ filePath: args.folder, originalName: path.basename(args.folder) }];
  } else {
    const matchedNames = fs
      .readdirSync(args.folder)
      .filter((f) => SUPPORTED_EXT_RE.test(f))
      .sort();
    if (matchedNames.length === 0) {
      console.error(`ERROR: No .csv, .jtl, .tsv, or .log files found in '${args.folder}'.`);
      process.exit(1);
    }
    files = matchedNames.map((name) => ({
      filePath: path.join(args.folder, name),
      originalName: name,
    }));
  }

  const cfgPath = path.join(PROJECT_ROOT, 'config.yaml');
  const config = fs.existsSync(cfgPath) ? yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {} : {};
  const rawDb = args.db || String(config.database_path || 'Data/Performance_Vault.db').trim();
  const dbPath = path.isAbsolute(rawDb) ? rawDb : path.resolve(PROJECT_ROOT, rawDb);
  const resolvedTool = args.tool || String(config.tool_type || 'auto').trim().toLowerCase() || 'auto';

  const metadataOverride =
    args.projectName || args.testName || args.appName || args.runId
      ? {
          projectName: args.projectName,
          testName: args.testName,
          appName: args.appName,
          runId: args.runId,
        }
      : null;

  const filterDescription = args.labelFilterParam ? `, label prefix='${args.labelFilterParam}'` : '';
  console.log(`>>> [Perf-Delta Node Ingest] Registering ${files.length} file(s) from '${args.folder}' (tool=${resolvedTool}${filterDescription})...`);
  const res = await registerCsvFiles({
    files,
    toolType: resolvedTool,
    dbPath,
    config,
    labelFilterParam: args.labelFilterParam,
    replaceExisting: args.replaceExisting,
    metadataOverride,
  });
  console.log(
    `>>> [SUCCESS] Registered Run ID '${res.runId}' (${String(res.toolType || resolvedTool).toUpperCase()}, Seq #${res.sequenceNum}) | ${res.projectName} - ${res.testName} | ${res.totalSamples.toLocaleString()} samples | Peak VUs=${res.peakVUs} | P95=${res.p95Rt}ms (${res.elapsedMs}ms)`
  );
}

main().catch((err) => {
  console.error(`>>> [ERROR] ${err?.message || err}`);
  process.exit(1);
});
