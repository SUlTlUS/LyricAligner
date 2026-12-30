$sibling = Join-Path $PSScriptRoot '..\..\HubertFA'
if ($env:LYRIC_ALIGNER_DATA_DIR -and $env:LYRIC_ALIGNER_DATA_DIR.Trim()) {
    $root = $env:LYRIC_ALIGNER_DATA_DIR.Trim()
} elseif (Test-Path -LiteralPath $sibling) {
    $root = (Resolve-Path $sibling).Path
} else {
    $root = Join-Path $PSScriptRoot 'data'
}
New-Item -ItemType Directory -Path $root -Force | Out-Null

$port = 19764
$cfgPath = Join-Path $root 'engine_config.json'
if (Test-Path -LiteralPath $cfgPath) {
    try {
        $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding utf8 | ConvertFrom-Json
        $p = [int]$cfg.port
        if ($p -ge 1024 -and $p -le 65535) { $port = $p }
    } catch {}
}
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { return }

$pyCandidates = @(
    (Join-Path $root '.venv\Scripts\python.exe'),
    (Join-Path $PSScriptRoot '.venv\Scripts\python.exe')
)
$python = ($pyCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1)
if (-not $python) { $python = 'python' }

Start-Process -FilePath $python -ArgumentList "-X utf8 server.py --port $port" -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardError "$root\rnp.log"
