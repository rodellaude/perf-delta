# Perf-Delta — Performance Observability & Reporting Platform

**Perf-Delta** is a **100% pure Node.js + DuckDB + React** performance testing analytics platform supporting **Apache JMeter**, **Tricentis NeoLoad**, **Grafana k6**, **OpenText LoadRunner**, **Gatling**, **Locust**, and **unlimited Custom CSV Profiles**. It streams raw test results directly into an embedded **DuckDB Vault** (`Data/Performance_Vault.db`) in under a second, serves a multi-theme live web dashboard over a **single LAN-accessible port (`:8080`)**, and exports self-contained, single-file **interactive offline HTML reports** directly from the browser.

---

## Key Features

- **Lightweight Single Runtime:** Runs purely on **Node.js 20+ LTS** with an embedded **DuckDB** database — zero external DB server or extra runtimes needed.
- **Flexible Multi-Tool Data Sources & Auto-Detection:**
  - **6 built-in presets** (JMeter, NeoLoad, k6, LoadRunner, Gatling, Locust) + **Custom CSV Profiles** configured in **Settings → Data Sources** (with sample file header inspection, delimiter/unit settings, and column autocomplete).
  - Supports `.csv`, `.jtl`, `.tsv`, and `.log` files with **Auto-Detect** and automatic fallback to **Manual Run Metadata** when filenames don't match the 5-segment naming convention.
- **Single-Port LAN Server (`:8080`):** Express serves both the built React UI (`dashboard-ui/dist`) and the DuckDB REST API (`/api/*`) on one port (`http://localhost:8080` and `http://<your-IP>:8080`).
- **Grafana-Style Read-Only Sharing & Admin RBAC:**
  - Stakeholders open the URL directly in **Read-Only Viewer** mode (zero login wall, clean presentation with internal AI provider badges hidden).
  - Admins sign in (`scrypt` password hashing in git-ignored `secrets.yaml` + `HttpOnly` session cookies) to unlock **Register Run**, **Diagnostic Charts**, **Chart Studio**, **Settings**, **DB Explorer**, and **AI Summary / Observation Generation**.
  - 1-click **`Share`** button copies the exact URL (`run`, `base`, `tab`, `range`, and multi-select filters).
- **Full-Stack Performance Analytics:**
  - **Overview:** Punchy plain-English Executive Summary (0 ms Rule-based + Admin-persisted **Google Gemini / Planit Amplify** AI summary in DuckDB), plain-English **Apdex** hover card, 4 KPIs with **1–4 Multi-Baseline Δ**, and synchronized Concurrency/Throughput & Latency charts with Copy PNG.
  - **Applications, Scenarios & Transactions + Unified Slide-Over Drilldown Drawer:** Click any Application, Scenario, or Transaction row to open a slide-over drawer with isolated live P95/Avg/TPS timelines, multi-baseline overlays, hierarchical child navigation (**App → Scenario → Transaction** with `← Back`), and scoped sub-sampler errors.
  - **9 Ready-to-Use Diagnostic Chart Tabs:** Response Time Histogram, Throughput (`Tx/Bucket | TPS | TPM`), Response Time Over Time (`Aggregated` + outlier-preserving `Raw Samples` scatter), Latency Breakdown (`Connect` / `TTFB` / `Download`), Scalability (Knee Curve), Percentile Profile (`P10 → P99.9`), Errors & HTTP Status, Top Bottlenecks (Pareto / Time-Impact), and Network Throughput & Payload Size Over Time — all with synchronized multi-baseline panels, Copy PNG, and **Add to Custom Charts**.
  - **Chart Studio & Custom Charts:** Tableau-style drag-and-drop visual builder (Columns, Rows, Color, Filters shelves; Grouped/Stacked Bar, Line, Area, Scatter; `Axes: Shared | Independent`; `Combine Measures`; inline `Response Time Bin (ms)`; `SLA Line` toggle; `Download Time`), reusable templates, and a **Custom Charts** gallery with Admin AI/Manual observations.
  - **Compare vs Base & Multi-Run Historical Trends:** Build-over-build P95/TPS/Apdex/Error trend charts, configurable build anchor (`Compare vs`), drift sensitivity (`±5%` / `±10%` / `±20%`), and Scenario/Transaction Drift Table.
  - **Multi-Select Include / Exclude Global Filters**, **Errors & Diagnostics**, **Help & Glossary Center**, and **Read-Only DuckDB SQL Explorer**.
- **Selectable Dark & Low-Glare Light Themes + Global Tooltips:**
  - **4 Dark Themes:** *Cyber Slate*, *Obsidian Graphite*, *Midnight Indigo*, *Coastal Dusk*.
  - **3 Low-Glare Light Themes (no harsh `#FFFFFF` glare):** *Soft Slate*, *Warm Stone*, *Sage Olive*.
  - Configure your preferred Dark and Light presets separately in **Settings → General**, then switch live with the 1-click **Light / Dark** button in the top bar. Every tooltip across the app uses theme-matched, viewport-clamped floating popovers.
- **Single-File Interactive Offline HTML Export (`HTML` button):** Exports a self-contained single-file React + Recharts report (`~1.3 MB`, zero external CDNs, with standalone SVG fallback) preserving your active run, up to 4 baselines, filters, saved AI summary, Custom Charts, and configured Dark/Light theme presets.

---

## Supported Performance Tools

| Tool Profile | File Extensions | Parser Mode | Notes |
|---|---|---|---|
| **Apache JMeter** | `.csv`, `.jtl` | `wide-csv` | Standard listener output (`timeStamp`, `elapsed`, `label`, `Latency`, `Connect`, `allThreads`, `bytes`, `sentBytes`). |
| **Tricentis NeoLoad** | `.csv` | `wide-csv` | Raw results CSV (`Time`, `Response time`, `Element`, `User Path`, `Virtual User ID`). |
| **Grafana k6** | `.csv` | `k6-csv` | `k6 run --out csv=results.csv` — natively extracts `http_req_duration` rows and joins `vus` concurrency in DuckDB. |
| **OpenText LoadRunner** | `.csv` | `wide-csv` | Raw transaction export — automatically scales `Response Time` in seconds (`s`) → milliseconds (`× 1,000`). |
| **Gatling** | `.log`, `.tsv`, `.csv` | `gatling-log` | Parses headerless `simulation.log` TSV `REQUEST` lines (`elapsed = endMs - startMs`, `OK`/`KO` status). |
| **Locust** | `.csv` | `wide-csv` | Per-request CSV logs (`timestamp`, `name`, `response_time`, `status_code`, `response_length`, `user_count`). |
| **Custom CSV Profiles** | `.csv`, `.tsv`, `.jtl`, `.log` | `wide-csv` / `k6-csv` / `gatling-log` | Define unlimited profiles in **Settings → Data Sources** (e.g., Artillery, BlazeMeter, Azure Load Testing, wrk) with custom delimiter, latency unit (`ms`/`s`), and column mappings. |

---

## Architecture Decision: Why Node.js + DuckDB Over R

Perf-Delta originally used an R + RMarkdown/Pandoc pipeline (`.engine/engine.R`) for CSV registration and static report rendering. We migrated 100% of ingestion, aggregation, and visualization to **Node.js + DuckDB + React** for five practical engineering reasons:

| Dimension | Legacy R / RMarkdown Pipeline | Current Node.js + DuckDB + React |
|---|---|---|
| **Ingestion & Aggregation** | Loaded full CSVs into R RAM via `vroom` + `dbWriteTable` (~15s+ per run). | Streams directly into DuckDB's native C++ `read_csv_auto(...)` engine (supporting multi-tool CSV/JTL/TSV/Gatling logs) and builds all 6 `agg_*` tables in **< 1 second**. |
| **Interactive Visuals & Diagnostics** | Pre-baked static charts; changing scope or SLA thresholds required re-rendering the entire report. | Live React + Recharts dashboard with **9 Diagnostic Chart tabs**, **Chart Studio**, **Unified Drilldown Drawer**, multi-select **Include / Exclude** filters, **Historical Trends**, **DB Explorer**, and live YAML-backed **Settings**. |
| **Offline Static HTML Export** | Spawned R + Pandoc/Quarto (~15–25s, `~6.3 MB` HTML files). | In-browser export builds a single-file interactive React + Recharts `.html` report (`~1.3 MB`, zero external CDNs) reflecting your exact active filters, Custom Charts, saved AI summary, and Dark/Light theme presets. |
| **Single-Runtime Portability** | Required R 4.x, 20 R packages (`RLibs/`), Pandoc, and Quarto; prone to DuckDB storage format mismatches. | **Single prerequisite (Node.js 20+ LTS)** — both ingestion and querying share the exact same `@duckdb/node-api` driver. |
| **Team & Client Collaboration** | Manual CLI execution and emailed HTML files only. | Single-port LAN server (`:8080`) with **Read-Only Viewer** sharing, **Admin Login**, Web UI **Register Run**, and 1-click **`Share`** URLs. |

---

## Prerequisites & Detailed Installation

Perf-Delta has **only one required runtime: Node.js 20+ LTS** (which bundles `npm`). DuckDB (`@duckdb/node-api`) ships prebuilt native binaries for Windows x64, Linux x64/arm64, and macOS (Intel & Apple Silicon) — no C++ compiler, Python, R, or external database server is required.

### System Requirements
| Requirement | Minimum / Supported |
|---|---|
| **Runtime** | **Node.js 20+ LTS** (20.x or 22.x LTS recommended) + `npm` 10+ |
| **Operating System** | Windows 10/11 / Server 2019+ (x64), Linux (x64 / arm64, glibc 2.28+ such as Ubuntu 20.04+, Debian 11+, RHEL 8/9), macOS 12+ (Intel or Apple Silicon) |
| **Memory & Disk** | 2 GB RAM minimum (4 GB+ recommended for multi-million-row CSVs); ~500 MB free disk for `node_modules` + space for `Data/Performance_Vault.db` |
| **Browser (Viewers)** | Any modern Chromium/Edge, Firefox, or Safari browser (zero installs for read-only stakeholders) |
| **Network Port** | TCP `8080` (configurable via `-Port` / `--port` or `DASHBOARD_API_PORT`) |

---

### Step 1: Install Node.js 20+ LTS

#### Windows
- **Option A — Official Installer (Recommended):**
  1. Download the **Node.js 22 LTS (`.msi`, 64-bit)** installer from [nodejs.org](https://nodejs.org/).
  2. Run the installer with default options (keep **"Add to PATH"** checked; you do *not* need the optional Chocolatey/native build tools checkbox).
  3. Close and reopen PowerShell.
- **Option B — Windows Package Manager (`winget`):**
  ```powershell
  winget install OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
  ```
- **PowerShell Script Execution Policy (Windows only):**
  If Windows blocks `.\launch-dashboard.ps1` or `.\register.ps1` with *"running scripts is disabled on this system"*, allow local scripts for your user once:
  ```powershell
  Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
  ```

#### Linux (Ubuntu / Debian)
```bash
# Install Node.js 22 LTS via NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

#### Linux (RHEL / Rocky / AlmaLinux / Fedora)
```bash
# Install Node.js 22 LTS via NodeSource
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs
```

#### macOS
```bash
# Using Homebrew (or download the macOS .pkg from https://nodejs.org/)
brew install node@22
```

#### Verify Node.js & npm
Open a **new** terminal and confirm both versions print cleanly (`node` should be `v20.x` or `v22.x`):
```bash
node -v
npm -v
```

---

### Step 2: Get the Perf-Delta Source Code (Git or ZIP)
If you plan to pull updates via Git, install Git first (optional if you already extracted a release ZIP):
- **Windows:** `winget install Git.Git` (or [git-scm.com](https://git-scm.com/))
- **Ubuntu / Debian:** `sudo apt-get install -y git`
- **RHEL / Rocky / Fedora:** `sudo dnf install -y git`
- **macOS:** `xcode-select --install`

Then clone or navigate to the project folder:
```bash
git clone <your-repo-url> perf-delta
cd perf-delta
```

---

### Step 3: Install Dependencies & Build
`launch-dashboard.ps1` (Windows) and `launch-dashboard.sh` (Linux/macOS) automatically install `node_modules` and build the production UI on first run. If you prefer to install and build manually (e.g., for headless Linux servers or CI):

```bash
# 1. Install backend API & DuckDB native driver
cd dashboard-api
npm install

# 2. Install frontend dependencies & build live UI + single-file offline HTML template
cd ../dashboard-ui
npm install
npm run build
```

> **Behind a Corporate Proxy or Custom Root CA?**
> Configure `npm` before running `npm install`:
> ```bash
> npm config set proxy http://<proxy-host>:<port>
> npm config set https-proxy http://<proxy-host>:<port>
> # If your organization uses a custom TLS inspection CA certificate:
> export NODE_EXTRA_CA_CERTS="/path/to/corporate-root-ca.pem"   # Linux/macOS
> # $env:NODE_EXTRA_CA_CERTS = "C:\certs\corporate-root-ca.pem" # Windows PowerShell
> ```

---

### Step 4: Air-Gapped / Offline Machine Installation (Optional)
For target machines with **no internet access**:
1. On an internet-connected Windows x64 machine, run:
   ```powershell
   .\package-offline.ps1
   ```
   This bundles the app, pre-installed `dashboard-api/node_modules` (including DuckDB), and the prebuilt `dashboard-ui/dist` (excluding `secrets.yaml` and `Data/`) into a single ZIP archive.
2. Copy the ZIP + the Node.js 20+/22 LTS `.msi` installer to the offline machine.
3. Install Node.js, extract the ZIP, and run `.\launch-dashboard.ps1` — no `npm install` or internet connection is needed.

---

### Step 5: Allow LAN Access Through the Firewall (Optional)
Perf-Delta binds to `0.0.0.0:8080` so teammates can view reports at `http://<your-IP>:8080`. If teammates cannot reach your machine, allow inbound TCP port `8080`:

- **Windows PowerShell (Run as Administrator):**
  ```powershell
  New-NetFirewallRule -DisplayName "Perf-Delta Dashboard (TCP 8080)" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow
  ```
- **Linux (`ufw` — Ubuntu/Debian):**
  ```bash
  sudo ufw allow 8080/tcp
  ```
- **Linux (`firewalld` — RHEL/Rocky/Fedora):**
  ```bash
  sudo firewall-cmd --permanent --add-port=8080/tcp
  sudo firewall-cmd --reload
  ```

---

## Quick Start

### 1. Start the Single-Port Live Server
```powershell
# Windows (PowerShell)
.\launch-dashboard.ps1
```
```bash
# Linux / macOS (chmod +x launch-dashboard.sh once)
./launch-dashboard.sh
```
- Installs `node_modules` and builds `dashboard-ui/dist` (plus `dist/offline-template.html`) automatically on first run.
- Prints both your local URL (`http://localhost:8080`) and LAN share URL (`http://<your-IP>:8080`).
- Optional flags:
  - `.\launch-dashboard.ps1 -Port 9000` / `./launch-dashboard.sh --port 9000` — run on a custom port
  - `.\launch-dashboard.ps1 -Rebuild` / `./launch-dashboard.sh --rebuild` — force rebuild of the React UI before starting
  - `.\launch-dashboard.ps1 -Dev` / `./launch-dashboard.sh --dev` — 2-port Vite HMR mode (`:5173` + `:8080`) for active frontend development
- **Headless Linux / Production (`systemd`):** After building `dashboard-ui/dist`, start without `--watch` using `cd dashboard-api && DASHBOARD_API_PORT=8080 DASHBOARD_HOST=0.0.0.0 node server.js`.

### 2. First-Time Admin Setup
1. Open `http://localhost:8080` and click **Login** in the top-right corner.
2. Create your Admin password (stored salted & `scrypt`-hashed in git-ignored `secrets.yaml`).
3. Open **Settings** (bottom of the left rail) to configure **SLA Thresholds**, **AI Provider** (Google Gemini or Planit Amplify), **Data Sources** (tool presets & custom CSV mappings), **Label Exclusions**, **Manage Runs**, and **General** (Dark & Light theme presets, timezones).

### 3. Register Test Runs (Web UI or CLI)
5-segment filenames auto-fill run metadata automatically:
```text
<ProjectName>_<TestType>_<AppName>_<BuildId>_<Timestamp>.csv
# Example: ECAN_PeakLoad_ECan-UAT_10008_20261126.csv
```
Non-standard filenames (such as `k6-output.csv` or `simulation.log`) are also supported — Perf-Delta automatically prompts for **Manual Run Metadata** (`Project`, `Test Type`, `App Name`, `Build ID`). `BuildId` / `runId` accepts **alphanumeric** values (e.g., `RC1`, `v2.4-beta`, `GH-1042`); avoid `_` when relying on filename auto-detection and avoid URL-reserved characters (`/`, `?`, `#`, `%`).

- **Option A — Web UI (Recommended):** Sign in as Admin → **Register Run** (left rail) or **Settings → Manage Runs** → choose **Auto-Detect** or a specific tool profile → drag-and-drop `.csv/.jtl/.tsv/.log` files or enter a server folder/file path → click **Register Run**.
- **Option B — CLI / CI:**
  ```powershell
  # Interactive wizard (Auto-Detect, all 6 built-in tools, custom profile IDs, optional manual metadata):
  .\register.ps1

  # Non-interactive with 5-segment filename + Auto-Detect:
  .\register.ps1 -rawResultsFolder "C:\Projects\Reports\perf-delta\RawResults\10008" -toolType auto

  # Non-standard filename (e.g., k6 or Gatling simulation.log) with manual metadata flags:
  .\register.ps1 -rawResultsFolder "C:\Results\simulation.log" -toolType auto -projectName "Shop" -testName "PeakLoad" -appName "Checkout" -runId "10010"

  # Direct Node.js CLI (Windows / Linux / macOS / CI):
  node dashboard-api/register-cli.js --folder="/path/to/k6-output.csv" --tool=auto --projectName=Shop --testName=Load --appName=API --runId=10010 --replaceExisting
  ```

---

## CI/CD Integration

Perf-Delta supports two non-interactive CI/CD ingestion patterns on **Linux, macOS, and Windows** runners:

| Pattern | Best For | How It Works | Concurrency / Locking |
|---|---|---|---|
| **Pattern A — Remote HTTP Upload API** *(Recommended)* | Ephemeral cloud runners (GitHub Actions, GitLab CI, Azure DevOps, Jenkins) pushing to a central Perf-Delta server. | Authenticates via `POST /api/auth/login`, uploads result files (`multipart/form-data`) to `POST /api/runs/register`, then logs out. | Safe for concurrent CI jobs — the central Express server serializes DuckDB access with no shared filesystem required. |
| **Pattern B — Direct Node.js CLI** | Self-hosted runners on the same host (or mounted volume) as `Data/Performance_Vault.db`. | Runs `node dashboard-api/register-cli.js --folder=... --tool=auto ...` directly against DuckDB (`0` = success, `1` = error). | DuckDB is single-writer; serialize concurrent jobs writing to the same `.db` file (or use Pattern A). |

> **CI Best Practices:** Pass `--replaceExisting` (`replaceExisting=true`) so retried CI jobs cleanly overwrite the same `runId` instead of failing with a duplicate error. Alphanumeric `runId` values (e.g., `GH-142`, `RC1`, `v2.4-build9`) are fully supported.

### GitHub Actions Example (Remote HTTP Upload + Optional SLA Gate)
Store `PERF_DELTA_URL` (e.g., `http://perf-delta.internal:8080`), `PERF_DELTA_USER`, and `PERF_DELTA_PASS` in repository Secrets/Variables:

```yaml
- name: Publish results to Perf-Delta
  env:
    PERF_DELTA_URL: ${{ vars.PERF_DELTA_URL }}
    PERF_DELTA_USER: ${{ secrets.PERF_DELTA_USER }}
    PERF_DELTA_PASS: ${{ secrets.PERF_DELTA_PASS }}
    RUN_ID: GH-${{ github.run_number }}
  run: |
    # 1. Authenticate as Admin (stores HttpOnly session cookie)
    curl -sf -c /tmp/pd.cookie \
      -H "Content-Type: application/json" \
      -d "{\"username\":\"${PERF_DELTA_USER}\",\"password\":\"${PERF_DELTA_PASS}\"}" \
      "${PERF_DELTA_URL}/api/auth/login" >/dev/null

    # 2. Upload result file(s) — repeat -F "files=@..." for multi-app runs
    curl -sf -b /tmp/pd.cookie \
      -F "files=@./results/k6-output.csv" \
      -F "toolType=auto" \
      -F "projectName=Shop" \
      -F "testName=PeakLoad" \
      -F "appName=CheckoutAPI" \
      -F "runId=${RUN_ID}" \
      -F "replaceExisting=true" \
      "${PERF_DELTA_URL}/api/runs/register"

    # 3. Clean up session cookie
    curl -sf -b /tmp/pd.cookie -X POST "${PERF_DELTA_URL}/api/auth/logout" >/dev/null || true
    rm -f /tmp/pd.cookie
```

### GitLab CI / Azure DevOps / Jenkins (Direct Node CLI on Shared Runner)
```bash
# Linux / macOS / Windows (Node.js 20+ LTS)
node dashboard-api/register-cli.js \
  --folder="./results/jmeter-results.jtl" \
  --tool=auto \
  --projectName="Shop" \
  --testName="PeakLoad" \
  --appName="CheckoutAPI" \
  --runId="BUILD-${BUILD_ID}" \
  --replaceExisting
```

### Optional Post-Run SLA Quality Gate & Dashboard Link
Query the public `GET /api/runs` endpoint after registration to inspect the run's SLA status (`PASSED` / `DEGRADED` / `FAILED`) and log a direct deep link for PR comments or Slack/Teams notifications:

```bash
STATUS=$(curl -sf "${PERF_DELTA_URL}/api/runs" | node -e "
  const runs = JSON.parse(require('fs').readFileSync(0,'utf8'));
  const r = runs.find(x => String(x.runId) === process.argv[1] || String(x.id).endsWith('-' + process.argv[1]));
  if (!r) process.exit(2);
  console.log(r.overallStatus + ' ' + r.id);
" "${RUN_ID}")
VERDICT=$(echo "$STATUS" | awk '{print $1}')
FULL_ID=$(echo "$STATUS" | awk '{print $2}')
echo "Perf-Delta Report: ${PERF_DELTA_URL}/?run=${FULL_ID} (Status: ${VERDICT})"
if [ "$VERDICT" = "FAILED" ]; then exit 1; fi
```

---

## Project Layout
```text
perf-delta/
├── launch-dashboard.ps1          # Single-port LAN server launcher (Windows, :8080)
├── launch-dashboard.sh           # Single-port LAN server launcher (Linux/macOS, :8080)
├── package-offline.ps1           # Optional air-gapped offline zip packager (Windows x64)
├── register.ps1                  # Pure-Node.js multi-tool registration CLI wrapper
├── config.yaml                   # Live workspace config (themes, tool_profiles, AI provider, exclusions, timezone)
├── secrets.yaml                  # Git-ignored secrets (Admin hash, Gemini key, Amplify token)
├── SLA/performance-sla.yaml      # SLA thresholds & per-transaction prefix overrides
├── Data/Performance_Vault.db     # Embedded DuckDB vault (raw + 6 agg_* tables + ai_summaries + diagnostic_charts)
├── dashboard-api/
│   ├── server.js                 # Express API + static UI host + Auth/RBAC + DuckDB analytics & studio queries
│   ├── ingest.js                 # Native DuckDB multi-parser ingestion (wide-csv, k6-csv, gatling-log) & agg_* builder
│   ├── toolProfiles.js           # 6 built-in tool presets, custom profile merging & sample file auto-detection
│   └── register-cli.js           # Standalone Node.js CLI for CI/terminal registration
└── dashboard-ui/                 # React 18 + TypeScript + Tailwind + Recharts multi-theme UI & offline bundle
```

---

## REST API Reference

Base URL: `http://localhost:8080` (or `http://<your-IP>:8080`). Admin endpoints require an authenticated `HttpOnly` `perf_delta_session` cookie and return `401 Unauthorized` for Read-Only Viewers.

### Public / Read-Only Endpoints
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Server health, DuckDB driver status, `hasAggTables` flag, and active SLA summary. |
| `GET` | `/api/runs` | Returns up to 25 registered Vault runs from pre-aggregated `agg_*` tables (including persisted `tool_type`). |
| `GET` | `/api/runs/:runId/timeseries` | Live filtered time-series buckets (`apps`, `scenarios`, `endpoints` with `include`/`exclude`). Used by Global Filters and the Unified Drilldown Drawer. |
| `GET` | `/api/runs/:runId/histogram` | Response Time Histogram bins with configurable width, cap mode, legend grouping, and multi-baseline overlays. |
| `GET` | `/api/runs/:runId/throughput` | Bucketed throughput (`Tx/Bucket`, `TPS`, `TPM`) over elapsed or clock time with multi-baseline comparison. |
| `GET` | `/api/runs/:runId/rt-over-time` | Aggregated response time lines/areas and outlier-preserving raw scatter samples over time. |
| `GET` | `/api/runs/:runId/diagnostics/:kind` | Advanced diagnostic payloads: `latency-breakdown`, `scalability`, `percentiles`, `errors-status`, `top-bottlenecks`, and `network-payload`. |
| `GET` | `/api/diagnostic-charts?runId=...` | Returns saved Custom Charts (and visibility toggle) for the selected run. |
| `GET` | `/api/ai-summary?scopeKey=...` | Fetches any Admin-persisted AI Executive Summary from DuckDB `ai_summaries` for the given scope. |
| `GET` | `/api/auth/status` | Returns `{ authenticated, username, setupRequired, themes: { darkTheme, lightTheme } }` for the current session. |

### Authentication Endpoints
| Method | Endpoint | Access | Description |
|---|---|---|---|
| `POST` | `/api/auth/setup` | First-run only | Creates the initial Admin account (`scrypt` hash in `secrets.yaml`) when `admin_password_hash` is not set. |
| `POST` | `/api/auth/login` | Public | Verifies Admin credentials and sets a 12-hour sliding `HttpOnly` session cookie. |
| `POST` | `/api/auth/logout` | Public | Invalidates the current session token and returns the browser to Read-Only Viewer mode. |
| `POST` | `/api/auth/change-password` | **Admin** | Verifies current password and updates `admin_password_hash` in `secrets.yaml`. |

### Admin-Only Endpoints
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/settings` | Reads `config.yaml` (including `sources` profiles & Dark/Light themes), `SLA/performance-sla.yaml`, and masked `secrets.yaml`. |
| `PUT` | `/api/settings` | Atomically updates `config.yaml`, `SLA/performance-sla.yaml`, and `secrets.yaml` with required-mapping validation for `wide-csv` profiles. |
| `POST` | `/api/settings/test-ai` | Tests live connectivity against the selected AI provider (**Google Gemini** or **Planit Amplify**). |
| `POST` | `/api/sources/inspect` | Uploads a sample `.csv/.jtl/.tsv/.log` file to auto-detect its tool profile, delimiter, headers, and preview rows. |
| `POST` | `/api/runs/inspect-path` | Previews a server-side folder or single `.csv/.jtl/.tsv/.log` file before zero-copy ingestion. |
| `POST` | `/api/runs/register` | Ingests result files via `multipart/form-data` or JSON (`folderPath`) with `toolType` (`auto` or profile ID), optional `metadataOverride`, and `replaceExisting`. |
| `DELETE` | `/api/runs/:runId` | Transactionally deletes a run across `performance_history*`, all 6 `agg_*` tables, `ai_summaries`, and `diagnostic_charts*`, then runs `CHECKPOINT`. |
| `POST` | `/api/ai-summary` | Generates an AI Executive Summary via the active provider and persists it in DuckDB `ai_summaries`. |
| `DELETE` | `/api/ai-summary?scopeKey=...` | Deletes a persisted AI summary for the specified scope. |
| `POST` | `/api/studio/query` | Executes dynamic Chart Studio shelf queries (Dimensions, Measures, `rt_bin`, `download_time`, filters) against DuckDB. |
| `GET/POST/DELETE` | `/api/studio/templates` | Lists, saves, and deletes reusable Chart Studio templates. |
| `POST/PUT/DELETE` | `/api/diagnostic-charts` | Creates, renames, reorders, toggles report visibility, deletes, and generates/saves AI or Manual observations on Custom Charts. |
| `GET` | `/api/db/schema` | Returns all tables, row counts, and column types in `Data/Performance_Vault.db` (`READ_ONLY`). |
| `POST` | `/api/db/query` | Runs a single read-only DuckDB SQL query (`SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `SUMMARIZE`, `PRAGMA`) with row cap. |

---

## Security & Hardening

Perf-Delta is designed for safe LAN, Linux server, and CI/CD deployments with defense-in-depth defaults:

- **Authentication & Password Storage:**
  - Admin passwords are salted and hashed with `crypto.scryptSync` (64-byte derived key) and verified via `crypto.timingSafeEqual`.
  - Credentials and AI API keys live in git-ignored `secrets.yaml` (masked in `GET /api/settings`; automatically `chmod 0600` on Linux/macOS) and are excluded from Offline HTML exports and `package-offline.ps1` zips.
  - **Brute-Force Protection:** `POST /api/auth/login` and `POST /api/auth/setup` enforce a per-IP sliding-window rate limit (max **10 failed attempts / 15 minutes** → HTTP `429 Too Many Requests` with `Retry-After`).
- **Session & Cookie Security:**
  - 256-bit `crypto.randomBytes(32)` tokens stored in `HttpOnly; SameSite=Lax` cookies (12-hour sliding TTL, capped session store with automatic expiry pruning).
  - Automatically appends `; Secure` when served over HTTPS or behind an HTTPS reverse proxy (`X-Forwarded-Proto: https`).
  - Rotating the Admin password (`POST /api/auth/change-password`) immediately revokes all previously issued sessions.
- **CORS & HTTP Security Headers:**
  - Disables `X-Powered-By` and sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Permissions-Policy`.
  - Restricts cross-origin browser requests to same-origin + local Vite dev (`http://localhost:5173`, `http://127.0.0.1:5173`). To allowlist additional frontend origins behind a reverse proxy, set:
    ```bash
    PERF_DELTA_CORS_ORIGINS=https://perf-ui.internal.example.com
    ```
- **DuckDB SQL Explorer Isolation:**
  - `POST /api/db/query` (Admin-only) opens DuckDB with `access_mode: 'READ_ONLY'` and `enable_external_access: 'false'`, and blocks DDL/write keywords, `PRAGMA`, and host file/secret inspection functions (`read_text`, `read_csv`, `glob`, `getenv`, `duckdb_secrets`).
- **Outbound AI URL Protection (SSRF Guard):**
  - `POST /api/settings/test-ai` requires `https://`, blocks loopback and cloud metadata endpoints (`localhost`, `127.0.0.0/8`, `169.254.169.254`, `::1`), and will not forward saved `secrets.yaml` keys to an unsaved custom URL. Set `PERF_DELTA_ALLOW_HTTP_AI=true` only if you run an internal HTTP LLM gateway.
- **Frontend & Export Safety:**
  - Zero `dangerouslySetInnerHTML`, `innerHTML`, or `eval()` usage; Offline HTML export escapes `</` (`<\\/`) in embedded JSON payloads and HTML-escapes document titles.
  - File uploads enforce extension allowlists (`.csv`, `.jtl`, `.tsv`, `.log`), sanitized temp filenames, `500 MB` per-file / `30`-file limits, and `2 MB` JSON body limits.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| **Teammates can't open `http://<your-IP>:8080`** | Windows Defender Firewall is blocking inbound TCP `8080`. | Run once in an elevated PowerShell: `New-NetFirewallRule -DisplayName "Perf-Delta 8080" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow` |
| **Port `8080` already in use** | Another local service is bound to `:8080`. | Start on another port: `.\launch-dashboard.ps1 -Port 8085` (avoid `:3001` on machines running `AMAgent.exe`). |
| **Non-standard filename during registration** | File doesn't match `<Project>_<TestType>_<App>_<BuildId>_<Timestamp>.csv` (e.g., `k6-output.csv`, `simulation.log`). | Fill in the **Manual Run Metadata** fields that appear automatically in **Register Run** / **Settings → Manage Runs**, or pass `-projectName`, `-testName`, `-appName`, `-runId` to `.\register.ps1`. |
| **`Run ID 'xxxx' already exists`** | That `BuildId` is already registered in `Performance_Vault.db`. | Enable **Replace existing run** in **Register Run** (or `-replaceExisting` in CLI), or delete the existing run in **Settings → Manage Runs**. |
| **AI Summary says key/token missing** | Active provider in **Settings → AI Executive Summary** has no saved credential. | Open **Settings → AI Executive Summary**, select **Google Gemini** or **Planit Amplify**, paste your key/token, click **Test Connection**, and **Save & Apply**. |
| **Forgot Admin password** | `admin_password_hash` is stored in git-ignored `secrets.yaml`. | Delete the `admin_password_hash` line in `secrets.yaml`, refresh `http://localhost:8080`, and click **Login** to run First-Time Admin Setup again. |
| **UI changes not visible on `:8080`** | Single-port mode serves the pre-built `dashboard-ui/dist/` bundle. | Run `.\launch-dashboard.ps1 -Rebuild` (or `./launch-dashboard.sh --rebuild`), or use `-Dev` / `--dev` for Vite hot-reload during development. |
| **DuckDB native binary error on Linux** | Windows `node_modules/` was copied to Linux, or an unsupported musl/Alpine image was used. | Run `npm install` directly on the Linux host (glibc x64/arm64, Node.js 20+ LTS) instead of copying `node_modules/` across OSes. |

---

## Transferring & Deploying on Restricted / Air-Gapped Corporate Networks

At runtime, **Perf-Delta is 100% self-contained locally** — all charts (Recharts), icons (Lucide), **Inter & JetBrains Mono fonts** (`@fontsource/*`), DuckDB vault, and offline Static HTML export make **zero external CDN requests**.
- **AI Executive Summary offline behavior:** **Planit Amplify** works if allowlisted on your corporate network; if no AI endpoint is reachable, Perf-Delta runs cleanly on its built-in **0 ms Rule-based Executive Summary**.

### Option A — Online / Corporate npm Mirror *(Default — Recommended)*
Use this whenever the target machine can reach `registry.npmjs.org` or an internal corporate npm mirror (Artifactory, Nexus, Azure Artifacts):
1. Install **Node.js 20+ LTS**.
2. *(Corporate mirror only)* Point npm to your internal registry:
   ```powershell
   npm config set registry https://<your-corporate-npm-mirror>/
   ```
3. Clone or copy this repository (copy `Data/Performance_Vault.db` and `secrets.yaml` if migrating existing runs/credentials).
4. Run `.\launch-dashboard.ps1` — dependencies and UI bundle bootstrap automatically.

### Option B — Air-Gapped Offline Bundle *(Fallback if npm Registry is Blocked)*
If the target machine has **no internet and no internal npm mirror**, package a ready-to-run offline zip on a connected machine (same OS/arch, e.g. Windows x64):
1. On a connected machine, run:
   ```powershell
   .\package-offline.ps1
   # Optional: include your existing DuckDB vault
   .\package-offline.ps1 -IncludeVault
   ```
   This builds `dist-offline/perf-delta-offline-win-x64.zip` containing `dashboard-api/` (+ `node_modules/`), `dashboard-ui/dist/` (with bundled local fonts & `offline-template.html`), `config.yaml`, `SLA/`, and launchers — **excluding `secrets.yaml` and raw result files**.
2. Copy the zip to the restricted machine, unzip, and run `.\launch-dashboard.ps1` — starts immediately with **zero internet access**.
