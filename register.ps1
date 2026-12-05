[CmdletBinding()]
param(
    [string]$rawResultsFolder = "",
    [string]$toolType = "auto",
    [string]$labelFilterParam = "",
    [string]$projectName = "",
    [string]$testName = "",
    [string]$appName = "",
    [string]$runId = "",
    [switch]$replaceExisting
)

###################################################
# register.ps1 - Perf-Delta Pure-Node.js Vault Registration CLI (Windows)
# Ingests JMeter, NeoLoad, k6, LoadRunner, Gatling, Locust, or Custom CSV results
# directly into Data/Performance_Vault.db using DuckDB's native C++ reader.
# Zero R dependency — requires only Node.js 20+ LTS.
###################################################
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$ApiDir = Join-Path $Root "dashboard-api"
$CliScript = Join-Path $ApiDir "register-cli.js"

# Refresh PATH so Node.js is found
$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
            [System.Environment]::GetEnvironmentVariable("Path", "User")
if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path "C:\Program Files\nodejs\node.exe")) {
    $env:Path = "C:\Program Files\nodejs;$env:Path"
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "ERROR: Node.js is not installed or not on PATH. Install Node.js 20+ LTS from https://nodejs.org/" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path (Join-Path $ApiDir "node_modules"))) {
    Write-Host ">>> Installing Node.js dependencies (dashboard-api)..." -ForegroundColor Cyan
    Push-Location $ApiDir
    try { npm install } finally { Pop-Location }
}

$isInteractive = [string]::IsNullOrWhiteSpace($rawResultsFolder)
if ($isInteractive) {
    Write-Host "--- Perf-Delta - DuckDB Vault Registration (Node.js) ---" -ForegroundColor Cyan
    Write-Host "Select Tool Profile:" -ForegroundColor Yellow
    Write-Host "0. Auto-Detect (Default)"
    Write-Host "1. Apache JMeter (.csv / .jtl)"
    Write-Host "2. Tricentis NeoLoad (.csv)"
    Write-Host "3. Grafana k6 (.csv)"
    Write-Host "4. OpenText LoadRunner (.csv)"
    Write-Host "5. Gatling (simulation.log / .tsv)"
    Write-Host "6. Locust (per-request .csv)"
    Write-Host "   Or type a custom profile ID from config.yaml"
    $toolChoice = (Read-Host "Enter choice (0-6, custom ID, or press Enter for Auto-Detect)").Trim()
    switch ($toolChoice) {
        ""  { $toolType = "auto" }
        "0" { $toolType = "auto" }
        "1" { $toolType = "jmeter" }
        "2" { $toolType = "neoload" }
        "3" { $toolType = "k6" }
        "4" { $toolType = "loadrunner" }
        "5" { $toolType = "gatling" }
        "6" { $toolType = "locust" }
        default { $toolType = $toolChoice.ToLower() }
    }

    Write-Host ""
    Write-Host "Filename convention (auto-filled when matched, otherwise provide manual metadata):" -ForegroundColor Cyan
    Write-Host "<ProjectName>_<TestType>_<AppName>_<BuildId>_<Timestamp>.csv" -ForegroundColor DarkGray
    Write-Host ""
    while ([string]::IsNullOrWhiteSpace($rawResultsFolder)) {
        $rawResultsFolder = (Read-Host "Enter FULL folder path or single result file (.csv, .jtl, .tsv, .log)").Trim().Trim('"')
        if ([string]::IsNullOrWhiteSpace($rawResultsFolder)) { Write-Host "Folder or file path is required!" -ForegroundColor Red }
    }
    Write-Host "Optional manual metadata (leave blank if filename matches 5-segment convention):" -ForegroundColor DarkGray
    if ([string]::IsNullOrWhiteSpace($projectName)) { $projectName = (Read-Host "  Project Name (optional)").Trim() }
    if ([string]::IsNullOrWhiteSpace($testName))    { $testName    = (Read-Host "  Test Type    (optional, e.g. PeakLoad)").Trim() }
    if ([string]::IsNullOrWhiteSpace($appName))     { $appName     = (Read-Host "  App Name     (optional)").Trim() }
    if ([string]::IsNullOrWhiteSpace($runId))       { $runId       = (Read-Host "  Build / Run ID (optional)").Trim() }
}

$cliArgs = @("--folder=$rawResultsFolder", "--tool=$toolType")
if (-not [string]::IsNullOrWhiteSpace($labelFilterParam)) { $cliArgs += "--labelFilterParam=$labelFilterParam" }
if (-not [string]::IsNullOrWhiteSpace($projectName))      { $cliArgs += "--projectName=$projectName" }
if (-not [string]::IsNullOrWhiteSpace($testName))         { $cliArgs += "--testName=$testName" }
if (-not [string]::IsNullOrWhiteSpace($appName))          { $cliArgs += "--appName=$appName" }
if (-not [string]::IsNullOrWhiteSpace($runId))            { $cliArgs += "--runId=$runId" }
if ($replaceExisting) { $cliArgs += "--replaceExisting" }
& node $CliScript @cliArgs
exit $LASTEXITCODE
