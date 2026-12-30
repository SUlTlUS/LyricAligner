param([switch]$RequireInstaller)

$ErrorActionPreference = 'Stop'
$serverDir = $PSScriptRoot
$venvPy = Join-Path $serverDir '..\..\HubertFA\.venv\Scripts\python.exe'
$py = if (Test-Path -LiteralPath $venvPy) { (Resolve-Path $venvPy).Path } else { 'python' }

& $py -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('PyInstaller') else 1)"
if ($LASTEXITCODE -ne 0) {
    Write-Error "PyInstaller is not installed in $py. Install with: `"$py`" -m pip install pyinstaller"
    exit 1
}

$serverVersion = '0.3.0'
$versionJsonPath = Join-Path $serverDir '..\version.json'
if (Test-Path -LiteralPath $versionJsonPath) {
    try {
        $verObj = Get-Content -LiteralPath $versionJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($verObj.serverVersion) { $serverVersion = [string]$verObj.serverVersion }
    } catch {
        Write-Warning "Failed to parse version.json, falling back to $serverVersion"
    }
}

Push-Location $serverDir
try {
    & $py -m PyInstaller --noconfirm --clean LyricAlignerServer.spec
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $outDir = Join-Path $serverDir 'dist\LyricAlignerServer'
    $dataDir = Join-Path $outDir 'data'
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

    $zipPath = Join-Path $serverDir 'dist\LyricAlignerServer-win64.zip'
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    Compress-Archive -Path $outDir -DestinationPath $zipPath -CompressionLevel Optimal
    Write-Output "Built: $zipPath"

    $iscc = $null
    $isccCmd = Get-Command iscc -ErrorAction SilentlyContinue
    if ($isccCmd) {
        $iscc = $isccCmd.Source
    } else {
        $candidates = @(
            (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
            (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
        )
        foreach ($cand in $candidates) {
            if ($cand -and (Test-Path -LiteralPath $cand)) {
                $iscc = $cand
                break
            }
        }
    }

    if ($iscc) {
        $issPath = Join-Path $serverDir 'installer.iss'
        & $iscc "/DMyAppVersion=$serverVersion" $issPath
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        $setupPath = Join-Path $serverDir "dist\LyricAlignerServer-Setup-$serverVersion.exe"
        Write-Output "Built: $setupPath"
    } elseif ($RequireInstaller) {
        Write-Error "Inno Setup 6 (ISCC.exe) not found, and -RequireInstaller was specified."
        exit 1
    } else {
        Write-Warning "Inno Setup 6 (ISCC.exe) not found; skipped installer build. Portable zip is ready."
    }
} finally {
    Pop-Location
}
