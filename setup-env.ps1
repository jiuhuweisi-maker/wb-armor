# 一键配置 Codex 使用环境
# 1) 幂等拉起四个反代服务（复用 start.ps1，端口已在跑则跳过）
# 2) 在本窗口前台运行 Codex 启动竞态守护（单实例，重复运行不会起多个守护）
# 服务是独立进程，关掉本窗口不影响；守护随本窗口运行，最小化即可。
param([switch]$NoGuard, [int]$GuardSeconds = 0)
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$guardScript = Join-Path $Root 'codex-crash-guard.ps1'
$lockFile = Join-Path $Root '.codex-guard.lock'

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

Write-Host '== 1/2 检查并拉起反代服务（8788 / 8790 / 4097 / 8792）=='
& (Join-Path $Root 'start.ps1') -NoWait

Write-Host ''
Write-Host '== 服务状态 =='
foreach ($p in 8788, 8790, 4097, 8792) {
  $up = [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
  Write-Host ('   ' + $p + ' : ' + $(if ($up) { 'ONLINE' } else { 'OFFLINE' }))
}

Write-Host ''
Write-Host '== 2/2 Codex 启动竞态守护 =='
if ($NoGuard) {
  Write-Host '   本次按参数跳过守护（-NoGuard），脚本结束。'
  exit 0
}
elseif (Test-GuardAlive) {
  Write-Host '   守护已在另一个窗口运行，本窗口不重复启动。'
  Write-Host '   可直接关闭本窗口；服务与守护均不受影响。'
  exit 0
}
else {
  $PID | Set-Content -Path $lockFile -Encoding ASCII
  Write-Host '   守护已在本窗口启动。请保持本窗口打开（可最小化）；关闭即停止守护。'
  Write-Host '   以后 Codex 弹窗会自动恢复，无需再做任何操作。'
  Write-Host ''
  # 同步进入守护循环；& 调用不新建进程，$PID 与锁文件一致
  if ($GuardSeconds -gt 0) { & $guardScript -MaxSeconds $GuardSeconds }
  else { & $guardScript }
}
