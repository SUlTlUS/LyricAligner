param([switch]$RequireVelopack)

$ErrorActionPreference = 'Stop'
$serverDir = $PSScriptRoot
$venvPy = Join-Path $serverDir '..\..\HubertFA\.venv\Scripts\python.exe'
$py = if (Test-Path -LiteralPath $venvPy) { (Resolve-Path $venvPy).Path } else { 'python' }

& $py -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('PyInstaller') else 1)"
if ($LASTEXITCODE -ne 0) {
    Write-Error "PyInstaller is not installed in $py. Install with: `"$py`" -m pip install pyinstaller"
    exit 1
}

$serverVersion = '0.4.3'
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
    $vpk = $null
    $vpkCmd = Get-Command vpk -ErrorAction SilentlyContinue
    if ($vpkCmd) {
        $vpk = $vpkCmd.Source
    } elseif ($env:USERPROFILE) {
        $cand = Join-Path $env:USERPROFILE '.dotnet\tools\vpk.exe'
        if (Test-Path -LiteralPath $cand) { $vpk = $cand }
    }

    if ($vpk) {
        $vpkDir = Join-Path $serverDir 'dist\velopack'
        New-Item -ItemType Directory -Path $vpkDir -Force | Out-Null
        $iconPath = Join-Path $serverDir 'tray.ico'
        & $vpk pack `
            --packId LyricAlignerServer `
            --packTitle "LyricAligner Server" `
            --packVersion $serverVersion `
            --packDir $outDir `
            --mainExe LyricAlignerServer.exe `
            --icon $iconPath `
            --outputDir $vpkDir
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Write-Output "Built Velopack packages in: $vpkDir"
    } elseif ($RequireVelopack) {
        Write-Error "Velopack CLI (vpk) not found, and -RequireVelopack was specified."
        exit 1
    } else {
        Write-Warning "Velopack CLI (vpk) not found; falling back to portable zip."
        $dataDir = Join-Path $outDir 'data'
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        $zipPath = Join-Path $serverDir 'dist\LyricAlignerServer-win64.zip'
        if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
        Compress-Archive -Path $outDir -DestinationPath $zipPath -CompressionLevel Optimal
        Write-Output "Built: $zipPath"
    }
} finally {
    Pop-Location
}
