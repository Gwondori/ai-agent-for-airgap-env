# airlock-wrapper.exe 를 배치하고 airlock.vsix 를 로컬 VS Code 에 설치한다. 설정 예시를 출력한다.
#
# 사용법: powershell -ExecutionPolicy Bypass -File install-windows.ps1 [-BinDir <경로>] [-LogDir <경로>] [-CliPath <claude.exe>] [-SkipExtension]
# - 배포 묶음(release\windows-<arch>) 안에서 실행하면 같은 폴더의 파일을, 저장소에서 실행하면 빌드 결과물을 사용한다.
# - 실행 중인 Claude Code 세션이 있어도 교체할 수 있다. 실행 중인 exe 는 덮어쓸 수 없지만 이름은 바꿀 수 있으므로
#   기존 파일을 .old 로 옮긴 뒤 새 파일을 넣는다. 이미 실행 중인 세션은 이전 파일로 계속 실행된다.
# - VS Code 사용자 설정은 수정하지 않는다. 출력된 설정을 직접 추가한다.
[CmdletBinding()]
param(
    [string]$BinDir = (Join-Path $env:LOCALAPPDATA 'airlock\bin'),
    [string]$LogDir = (Join-Path $env:LOCALAPPDATA 'airlock\logs'),
    [string]$CliPath = '',
    [switch]$SkipExtension
)

$ErrorActionPreference = 'Stop'

$WrapperName = 'airlock-wrapper.exe'
$VsixName = 'airlock.vsix'
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Find-Artifact {
    param([string[]]$Candidates)
    foreach ($candidate in $Candidates) {
        if (Test-Path -PathType Leaf $candidate) {
            return (Resolve-Path $candidate).Path
        }
    }
    throw "not found: $($Candidates -join ', ')"
}

function Install-Wrapper {
    param([string]$Source, [string]$Directory)
    New-Item -ItemType Directory -Force $Directory | Out-Null
    $target = Join-Path $Directory $WrapperName
    $staged = "$target.new"
    $previous = "$target.old"
    Copy-Item $Source $staged -Force
    if (Test-Path $previous) {
        try {
            Remove-Item $previous -Force -ErrorAction Stop
        }
        catch {
            throw "$previous is still in use by a running session. Close Claude Code sessions and retry."
        }
    }
    if (Test-Path $target) {
        Rename-Item $target (Split-Path -Leaf $previous)
    }
    Rename-Item $staged $WrapperName
    if (Test-Path $previous) {
        try {
            Remove-Item $previous -Force -ErrorAction Stop
        }
        catch {
            Write-Host "previous wrapper is in use and was kept as $previous (removed on the next install)"
        }
    }
    return $target
}

function ConvertTo-JsonString {
    param([string]$Value)
    return ($Value | ConvertTo-Json)
}

$wrapperSource = Find-Artifact @((Join-Path $PSScriptRoot $WrapperName), (Join-Path $RepoRoot "airlock-wrapper\target\release\$WrapperName"))
$wrapperPath = Install-Wrapper -Source $wrapperSource -Directory $BinDir
New-Item -ItemType Directory -Force $LogDir | Out-Null
Write-Host "wrapper installed: $wrapperPath"

if (-not $SkipExtension) {
    $vsix = Find-Artifact @((Join-Path $PSScriptRoot $VsixName), (Join-Path $RepoRoot "airlock\$VsixName"))
    $code = Get-Command code -ErrorAction SilentlyContinue
    if ($null -eq $code) {
        Write-Host "VS Code CLI (code) is not in PATH. Install $vsix with 'Extensions: Install from VSIX...'."
    }
    else {
        & $code.Source --install-extension $vsix --force
        if ($LASTEXITCODE -ne 0) {
            throw "extension install failed (exit $LASTEXITCODE)"
        }
    }
}

$envEntries = @("        { `"name`": `"AIRLOCK_LOG_DIR`", `"value`": $(ConvertTo-JsonString $LogDir) }")
if ($CliPath -ne '') {
    $envEntries += "        { `"name`": `"AIRLOCK_CLI_PATH`", `"value`": $(ConvertTo-JsonString $CliPath) }"
}
Write-Host ''
Write-Host 'Add the following to the VS Code user settings (Preferences: Open User Settings (JSON)).'
Write-Host 'Replace any existing claudeCode.claudeProcessWrapper / claudeCode.environmentVariables entries.'
Write-Host ''
Write-Host "    `"claudeCode.claudeProcessWrapper`": $(ConvertTo-JsonString $wrapperPath),"
Write-Host '    "claudeCode.environmentVariables": ['
Write-Host ($envEntries -join ",`n")
Write-Host '    ]'
