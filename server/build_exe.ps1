$ErrorActionPreference = 'Stop'
$serverDir = $PSScriptRoot
$venvPy = Join-Path $serverDir '..\..\HubertFA\.venv\Scripts\python.exe'
$py = if (Test-Path -LiteralPath $venvPy) { (Resolve-Path $venvPy).Path } else { 'python' }

& $py -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('PyInstaller') else 1)"
if ($LASTEXITCODE -ne 0) {
    Write-Error "PyInstaller is not installed in $py. Install with: `"$py`" -m pip install pyinstaller"
    exit 1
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
} finally {
    Pop-Location
}
