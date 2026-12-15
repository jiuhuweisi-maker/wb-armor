# 一键配置 Codex 使用环境
# 1) 幂等拉起四个反代服务（复用 start.ps1，端口已在跑则跳过）
# 2) 在本窗口前台运行 Codex 启动竞态守护（单实例，重复运行不会起多个守护）
# 服务是独立进程，关掉本窗口不影响；守护随本窗口运行，最小化即可。
param([switch]$NoGuard, [int]$GuardSeconds = 0)
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$guardScript = Join-Path $Root 'codex-crash-guard.ps1'
$lockFile = Join-Path $Root '.codex-guard.lock'
$setupLog = Join-Path $Root 'logs\setup-env.log'

# 所有输出同时落盘：窗口最小化/秒退时也能查到原因
function Write-Setup([string]$msg) {
  $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $msg
  Write-Host $line
  try {
    $dir = Split-Path -Parent $setupLog
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Add-Content -LiteralPath $setupLog -Value $line -Encoding UTF8
  } catch { }
}

function Test-GuardAlive {
  if (-not (Test-Path $lockFile)) { return $false }
  $oldPid = 0
  $raw = (Get-Content $lockFile -Raw -ErrorAction SilentlyContinue)
  if (-not $raw) { return $false }
  if (-not [int]::TryParse($raw.Trim(), [ref]$oldPid)) { return $false }
  if ($oldPid -eq $PID) { return $false }
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid" -ErrorAction SilentlyContinue
  if ($null -eq $p) { return $false }
  return [bool]($p.CommandLine -like '*codex-crash-guard.ps1*' -or $p.CommandLine -like '*setup-env.ps1*')
}

Write-Setup '== 1/2 检查并拉起反代服务（8788 / 8790 / 4097 / 8792）=='
try {
  & (Join-Path $Root 'start.ps1') -NoWait
}
catch {
  Write-Setup ('   服务启动异常：' + $_.Exception.Message)
  Write-Setup '   继续尝试守护；请查看 logs\*.err.log 排查具体服务。'
}

Write-Setup ''
Write-Setup '== 服务状态 =='
foreach ($p in 8788, 8790, 4097, 8792) {
  # 8788 冷启动慢（60-90s），每个端口最多等 120 秒再下结论，避免误报 OFFLINE
  $deadline = (Get-Date).AddSeconds(120)
  while (-not (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
  }
  $up = [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
  Write-Setup ('   ' + $p + ' : ' + $(if ($up) { 'ONLINE' } else { 'OFFLINE' }))
}

Write-Setup ''
Write-Setup '== 2/2 Codex 启动竞态守护 =='
if ($NoGuard) {
  Write-Setup '   本次按参数跳过守护（-NoGuard），脚本结束。'
  exit 0
}
elseif (Test-GuardAlive) {
  Write-Setup '   守护已在另一个窗口运行，本窗口不重复启动。'
  Write-Setup '   可直接关闭本窗口；服务与守护均不受影响。'
  exit 0
}
else {
  $PID | Set-Content -Path $lockFile -Encoding ASCII
  Write-Setup '   守护已在本窗口启动。请保持本窗口打开（可最小化）；关闭即停止守护。'
  Write-Setup '   以后 Codex 弹窗会自动恢复，无需再做任何操作。'
  Write-Setup ''
  # 同步进入守护循环；& 调用不新建进程，$PID 与锁文件一致
  if ($GuardSeconds -gt 0) { & $guardScript -MaxSeconds $GuardSeconds }
  else { & $guardScript }
}
