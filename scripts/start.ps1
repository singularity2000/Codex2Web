param([switch]$NoBrowser, [int]$Port = 4237, [int]$DebugPort = 9222, [string]$DataDirectory)
$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSScriptRoot
if (-not $DataDirectory) { $DataDirectory = Join-Path $projectDirectory '.codex2web' }
$DataDirectory = [IO.Path]::GetFullPath($DataDirectory)
$startupMutex = $null
$ownsMutex = $false
try {
    $startupMutex = New-Object System.Threading.Mutex($false, "Local\Codex2Web-start-$Port")
    try { $ownsMutex = $startupMutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { throw '网关正在启动，请稍后重试。' }
    New-Item -ItemType Directory -Path $DataDirectory -Force | Out-Null
    $nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
    $nodeVersionText = [string](& $nodeExecutable --version)
    if ($LASTEXITCODE -ne 0 -or $nodeVersionText -notmatch '^v(\d+)\.') { throw 'Node.js 版本检测失败，请重试。' }
    $nodeMajorVersion = [int]$Matches[1]
    if ($nodeMajorVersion -lt 22) { throw '需要 Node.js 22 或以上。' }
    $health = $null
    try { $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2 } catch { }
    if ($health) {
        if ($health.application -ne 'codex2web') { throw "端口 $Port 被其他程序占用。" }
        if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$Port" }
        exit 0
    }
    . (Join-Path $PSScriptRoot 'independent-process.ps1')
    # WMI starts Node directly. No nested PowerShell command or quoting of the data path.
    $worker = Join-Path $PSScriptRoot 'run-gateway.mjs'
    $commandLine = '"{0}" "{1}" start --port {2} --cdp-port {3}' -f $nodeExecutable, $worker, $Port, $DebugPort
    [IO.File]::WriteAllText((Join-Path $DataDirectory 'stdout.log'), '', [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $DataDirectory 'stderr.log'), '', [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $DataDirectory 'bootstrap.log'), '', [Text.UTF8Encoding]::new($false))
    $workerPid = Start-Codex2WebIndependentProcess -CommandLine $commandLine -WorkingDirectory $DataDirectory
    $startupClock = [Diagnostics.Stopwatch]::StartNew()
    while ($startupClock.Elapsed.TotalSeconds -lt 30) {
        Start-Sleep -Milliseconds 250
        try { $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 1 } catch { $health = $null }
        if ($health -and $health.application -eq 'codex2web') {
            if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$Port" }
            exit 0
        }
        if (-not (Get-Process -Id $workerPid -ErrorAction SilentlyContinue)) {
            $failureLog = [string](Get-Content -LiteralPath (Join-Path $DataDirectory 'stderr.log') -Encoding UTF8 -Raw)
            if ([string]::IsNullOrWhiteSpace($failureLog)) { $failureLog = [string](Get-Content -LiteralPath (Join-Path $DataDirectory 'bootstrap.log') -Encoding UTF8 -Raw) }
            if ([string]::IsNullOrWhiteSpace($failureLog)) { $failureLog = "Node.js 进程 $workerPid 在网关就绪前退出，未写入错误日志。请检查系统安全提示与 $DataDirectory。" }
            throw ([string]$failureLog).Trim()
        }
    }
    throw "网关在 30 秒内未响应，请检查系统安全提示和 $DataDirectory\stderr.log。"
} catch {
    if ($NoBrowser) { Write-Error $_.Exception.Message; exit 1 }
    Add-Type -AssemblyName System.Windows.Forms
    $errorSummary = [string](($_.Exception.Message -split '\r?\n' | Where-Object { $_.Trim() } | Select-Object -First 1))
    if ($errorSummary.Length -gt 180) { $errorSummary = $errorSummary.Substring(0, 180) + '…' }
    [System.Windows.Forms.MessageBox]::Show("启动失败`n$errorSummary`n`n日志：$DataDirectory\stderr.log", 'Codex2Web', 'OK', 'Error') | Out-Null
    exit 1
} finally {
    if ($ownsMutex) { $startupMutex.ReleaseMutex() }
    if ($startupMutex) { $startupMutex.Dispose() }
}
