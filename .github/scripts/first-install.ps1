#Requires -Version 7.4
# Run only on an unpacked snapshot in the disposable Windows job. Never launch the installed copy.
$ErrorActionPreference = 'Stop'
# Node emits UTF-8 even when the Windows console uses a legacy code page.
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$PSNativeCommandUseErrorActionPreference = $true
$src = (Get-Item -LiteralPath "$PSScriptRoot\..\..").FullName
$work = Join-Path $env:RUNNER_TEMP 'fp-build'
$homeDir = Join-Path $env:RUNNER_TEMP 'Pocket 新用户'
if ((Split-Path (Split-Path $src)) -ne $env:RUNNER_TEMP -or $env:READ_TOKEN) { throw 'Expected isolated ZIP step' }
foreach ($path in '.git', 'data', 'release', 'app/node_modules', 'app/python/runtime') {
    if (Test-Path -LiteralPath (Join-Path $src $path)) { throw "Not a fresh ZIP: $path" }
}
New-Item -ItemType Directory -Path $work, $homeDir | Out-Null
Set-Location -LiteralPath "$src\app"

# Probe setup with each prerequisite missing from PATH. The absolute interpreter only runs the probe.
$node = (Get-Command node.exe).Source
$python = (Get-Command python.exe).Source
$git = (Get-Command git.exe).Source
$env:Path = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\Wbem;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
if (Get-Command node.exe, npm.cmd, python.exe, git.exe -ErrorAction SilentlyContinue) { throw 'Unexpected global tools' }
foreach ($tool in $node, $python, $git) {
    $name = Split-Path -Leaf $tool
    $PSNativeCommandUseErrorActionPreference = $false
    $missing = & $python -I -B -X utf8 scripts/setup-windows.py --check 2>&1
    $PSNativeCommandUseErrorActionPreference = $true
    if ($LASTEXITCODE -ne 1 -or !"$missing".Contains($name)) { throw "Expected missing $name, got: $missing" }
    Write-Host "Missing $name correctly rejected"
    $env:Path = "$(Split-Path $tool);$env:Path"
}
node -p "process.version+' '+process.arch"
python -I -B -c "import sys, venv, pip; print(sys.implementation.name, sys.version, sys.maxsize > 2**32)"
git --version

$kit = Join-Path $work 'kit'
$prep = Join-Path $work 'npm-prep'
New-Item -ItemType Directory -Path $kit, $prep | Out-Null
$env:NPM_CONFIG_USERCONFIG = "$work\empty-user.npmrc"
$env:NPM_CONFIG_GLOBALCONFIG = "$work\empty-global.npmrc"
$env:NPM_CONFIG_CACHE = "$work\npm-cache"
$env:NPM_CONFIG_REGISTRY = 'https://registry.npmjs.org/'
$env:NPM_CONFIG_REPLACE_REGISTRY_HOST = 'always'
$env:NPM_CONFIG_UPDATE_NOTIFIER = 'false'
$env:NPM_CONFIG_IF_PRESENT = 'false'
$env:PIP_CONFIG_FILE = 'NUL'
npm.cmd --version
Copy-Item -LiteralPath 'package.json', 'package-lock.json' -Destination $prep
Push-Location -LiteralPath $prep
npm.cmd ci --ignore-scripts --no-audit --no-fund --cache "$kit\cache" --loglevel=http 2>&1 | Tee-Object -Variable npmLog
$requests = @($npmLog | Where-Object { $_ -match 'http fetch GET 200 ' })
if (!$requests.Count -or ($requests -notmatch 'GET 200 https://registry\.npmjs\.org/')) { throw 'Unexpected npm source' }
$locked = (Get-Content -Raw package-lock.json | ConvertFrom-Json -AsHashtable).packages.Count - 1
$installed = (Get-Content -Raw node_modules/.package-lock.json | ConvertFrom-Json -AsHashtable).packages.Count
if ($installed -ne $locked) { throw "Installed $installed of $locked packages" }
Write-Host "Cold npm install: $installed packages from registry.npmjs.org"
Pop-Location
python -I -B -X utf8 -m pip --isolated --disable-pip-version-check download --no-cache-dir --index-url https://pypi.org/simple --only-binary=:all: --require-hashes -r python/requirements.lock -d "$kit\wheels"

# Exercise the exact download table in docs/AI-INSTALL.md. Setup and pack also verify their own pins.
$guide = Get-Content -Raw -Encoding utf8 -LiteralPath "$src\docs\AI-INSTALL.md"
$archives = [regex]::Matches($guide, '(?m)^\| \[([\w.-]+\.zip)\]\((https://[^)]+)\) \| `([0-9a-f]{64})` \|\r?$')
if ($archives.Count -ne 3) { throw 'Expected three pinned ZIPs in the install guide' }
foreach ($entry in $archives) {
    $name, $url, $hash = ($entry.Groups[1..3]).Value
    if ($url -cnotmatch '^https://(www\.python\.org/ftp/python|github\.com/(electron/electron|NevermindNilas/TAS-FFMPEG)/releases/download)/[\w.-]+/[\w.-]+\.zip$' -or
        !$url.EndsWith("/$name")) { throw "Unexpected archive source: $name" }
    $file = Join-Path $kit $name
    Invoke-WebRequest -Uri $url -OutFile $file
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash) { throw "Checksum mismatch: $name" }
    Write-Host "Verified $name SHA256 $hash"
}

$env:POCKET_PORTABLE_KIT = $kit
$env:NPM_CONFIG_OFFLINE = 'true'
python -I -B -X utf8 scripts/setup-windows.py --offline $kit
python -I -B -X utf8 scripts/setup-windows.py --check
# pack already runs the full isolated suite.
npm.cmd run pack -- --embedded | Tee-Object -Variable packLog
$stages = @($packLog -cmatch '^\[PACK-STAGING\] ')
$ready = @($packLog -cmatch '^\[PACK-READY\] ')
if ($stages.Count -ne 1 -or $ready.Count -ne 1) { throw 'Missing or ambiguous build output' }
$stage = $stages[0].Substring('[PACK-STAGING] '.Length)
if ((Split-Path $stage) -ne "$src\release" -or (Split-Path -Leaf $stage) -notmatch '^\.staging-[a-z0-9]+$') {
    throw 'Unexpected candidate location'
}
$folder = '收藏口袋-win32-x64'
$candidate = Join-Path $stage $folder
$exe = Join-Path $candidate '收藏口袋.exe'
if (!$ready[0].EndsWith(" $exe")) { throw 'Candidate does not match PACK-READY' }
npm.cmd run test:safety:window
npm.cmd run test:ui
# test:staged checks stage-ready.json, launches only in isolated mode and verifies restart.
npm.cmd run test:staged -- $exe

# Simulate placing the app and shortcut outside the build. Check every copied file, then probe the moved runtime.
$dest = Join-Path $homeDir $folder
if (Test-Path -LiteralPath $dest) { throw 'Installation target exists' }
Copy-Item -LiteralPath $candidate -Destination $dest -Recurse -Force
function Get-InstallFiles($dir) {
    foreach ($file in Get-ChildItem -LiteralPath $dir -File -Recurse -Force) {
        $relative = [IO.Path]::GetRelativePath($dir, $file.FullName)
        "$relative $((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash)"
    }
}
$before = @(Get-InstallFiles $candidate)
$after = @(Get-InstallFiles $dest)
if (!$before.Count -or (Compare-Object $before $after -CaseSensitive)) { throw 'Installation copy differs from candidate' }
Write-Host "Installed and verified $($after.Count) files by relative path and SHA256"
python -I -B -X utf8 scripts/build-embedded-python.py verify --target "$dest\python" --source-script "$dest\resources\app\src\main\transcribe-audio.py" --work "$work\probe"
node -e @"
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.argv[1];
const main = path.join(root, 'resources/app/src/main');
const { buildPythonInvocation } = require(path.join(main, 'video-transcriber.js'));
const call = buildPythonInvocation({scriptPath:path.join(main, 'transcribe-audio.py'), execPath:path.join(root, '收藏口袋.exe'), env:{}});
assert.equal(call.executable, path.join(root, 'python/Scripts/python.exe'));
assert.equal(call.ffmpeg, path.join(root, 'python/Scripts/ffmpeg-tas/ffmpeg.exe'));
"@ $dest

$target = Join-Path $dest '收藏口袋.exe'
$link = Join-Path $homeDir '收藏口袋.lnk'
if (Test-Path -LiteralPath $link) { throw 'Shortcut already exists' }
# WScript.Shell rejects characters outside the Windows code page. The Shell link object supports Unicode.
New-Item -ItemType File -Path $link | Out-Null
$shortcut = (New-Object -ComObject Shell.Application).NameSpace($homeDir).ParseName('收藏口袋.lnk').GetLink
$shortcut.Path = $target
$shortcut.WorkingDirectory = $dest
$shortcut.SetIconLocation($target, 0)
$shortcut.Save($link)
$check = (New-Object -ComObject Shell.Application).NameSpace($homeDir).ParseName('收藏口袋.lnk').GetLink
$icon = ''
$index = $check.GetIconLocation([ref]$icon)
if (!(Test-Path -LiteralPath $target -PathType Leaf) -or $check.Path -ne $target -or
    $check.WorkingDirectory -ne $dest -or $icon -ne $target -or $index -ne 0 -or
    $check.Arguments -or (Test-Path -LiteralPath "$dest\data")) { throw 'Installed shortcut or data location invalid' }
Write-Host 'PASS first install: embedded Python, FFmpeg and shortcut verified. Daily launch excluded.'
