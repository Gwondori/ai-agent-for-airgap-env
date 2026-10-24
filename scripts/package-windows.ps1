# Windows 에서 직접 배포 묶음을 만든다: airlock.vsix(airlock-wrapper.exe, airlock-codex-wrapper.exe, airlock-remote.vsix 포함), 설치 안내.
# airlock-remote.vsix 도 따로 넣는다. airlock 이 원격에 자동 설치하지 못할 때 직접 설치하는 용도다.
#
# 사용법 (저장소 루트에서): powershell -ExecutionPolicy Bypass -File scripts\package-windows.ps1
# 결과: release\win32-<arch>\ 와 release\airlock-win32-<arch>.zip (scripts/package-all.sh 와 같은 이름)
# 전제: rustup MSVC 툴체인(Visual Studio Build Tools), Node.js. npm install 은 이 스크립트가 수행한다.
# C 런타임 정적 링크는 저장소 루트 .cargo\config.toml 에서 지정한다.
[CmdletBinding()]
param(
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $PSScriptRoot
$Manifest = Join-Path $Root 'airlock-claude-code-wrapper\Cargo.toml'
$CodexManifest = Join-Path $Root 'airlock-codex-wrapper\Cargo.toml'
$Arch = if ([Environment]::Is64BitOperatingSystem -and $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$Out = Join-Path $Root "release\win32-$Arch"
$Zip = Join-Path $Root "release\airlock-win32-$Arch.zip"

function Invoke-Step {
    param([string]$Name, [scriptblock]$Action)
    Write-Host "==> $Name"
    & $Action
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed (exit $LASTEXITCODE)"
    }
}

Push-Location $Root
try {
    if (-not $SkipTests) {
        Invoke-Step 'cargo test' { cargo test --manifest-path $Manifest }
        Invoke-Step 'cargo test (codex)' { cargo test --manifest-path $CodexManifest }
    }
    Invoke-Step 'cargo build' { cargo build --release --manifest-path $Manifest }
    Invoke-Step 'cargo build (codex)' { cargo build --release --manifest-path $CodexManifest }
    Invoke-Step 'npm install' { npm install --no-audit --no-fund }
    if (-not $SkipTests) {
        Invoke-Step 'npm typecheck' { npm run typecheck }
        Invoke-Step 'npm test' { npm test }
    }
    $wrapper = Join-Path $Root 'airlock-claude-code-wrapper\target\release\airlock-wrapper.exe'
    $codexWrapper = Join-Path $Root 'airlock-codex-wrapper\target\release\airlock-codex-wrapper.exe'
    Invoke-Step 'bundle airlock' { node (Join-Path $Root 'scripts\bundle-airlock.mjs') --wrapper $wrapper --codex-wrapper $codexWrapper --target "win32-$Arch" }

    if (Test-Path $Out) {
        Remove-Item -Recurse -Force $Out
    }
    if (Test-Path $Zip) {
        Remove-Item -Force $Zip
    }
    New-Item -ItemType Directory -Force $Out | Out-Null
    Copy-Item (Join-Path $Root 'airlock\airlock.vsix'), (Join-Path $Root 'airlock-remote\airlock-remote.vsix') $Out
    Copy-Item (Join-Path $Root 'docs\install-windows.md') (Join-Path $Out 'INSTALL.md')
    Compress-Archive -Path $Out -DestinationPath $Zip

    Write-Host "packaged: $Out"
    Get-ChildItem $Out, $Zip | Format-Table Name, Length -AutoSize
}
finally {
    Pop-Location
}
