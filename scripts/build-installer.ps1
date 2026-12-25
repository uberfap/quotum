$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Output "1. Packaging Zen Browser companion XPI..."
$distDir = Join-Path $root "browser-companion\dist"
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$xpiPath = Join-Path $distDir "quotum-companion-0.2.0.xpi"
if (Test-Path $xpiPath) { Remove-Item $xpiPath -Force }
python -c "
import zipfile, os
src = r'$root\browser-companion\zen'
out = r'$xpiPath'
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zf:
    for fn in sorted(os.listdir(src)):
        if fn.endswith('.md'): continue
        full = os.path.join(src, fn)
        if os.path.isfile(full):
            zf.write(full, fn)
print('Packaged', out)
"

Write-Output "2. Building quotum-host.exe (release)..."
cargo build -p quotum --bin quotum-host --release
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$resDir = Join-Path $root "src-tauri\resources"
New-Item -ItemType Directory -Force -Path $resDir | Out-Null
Copy-Item (Join-Path $root "target\release\quotum-host.exe") (Join-Path $resDir "quotum-host.exe") -Force

Write-Output "3. Building Tauri NSIS installer (v0.1.0)..."
cmd /c npx tauri build --config src-tauri/tauri.bundle.conf.json
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output "Installer build complete."
