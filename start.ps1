param([switch]$NoWait)

# wb-armor 一键启动（Codex 链路）
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$env:PYTHONPATH = $Root
$env:WB_CODEX = '1'

# 双击 .cmd 时 PowerShell 继承的是资源管理器 PATH，不含 WorkBuddy 内置 Node 目录，
# 导致 Get-Command opencode/node 找不到。这里显式补进 PATH，并保留绝对路径候选兜底。
$wbVersions = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
$wbNodeDirs = @()
if (Test-Path -LiteralPath $wbVersions) {
  $wbNodeDirs = @(Get-ChildItem -LiteralPath $wbVersions -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
  $env:PATH = ($wbNodeDirs -join ';') + ';' + $env:PATH
}

# PowerShell 5.1 Start-Process 遇到 HTTPS_PROXY / https_proxy 同时存在会抛异常
foreach ($n in @('https_proxy', 'http_proxy', 'no_proxy')) {
  Remove-Item -Path "Env:$n" -ErrorAction SilentlyContinue
}

$GW    = Join-Path $Root 'gw\workbuddy2api'
$Logs  = Join-Path $Root 'logs'
$Py    = Join-Path $GW '.venv\Scripts\python.exe'
$Proxy = Join-Path $GW 'server\codebuddy_proxy.py'
$Session = Join-Path $env:USERPROFILE '.workbuddy-ai-session.json'
$ProxyLog = Join-Path $GW 'logs\proxy-intl.jsonl'
New-Item -ItemType Directory -Force -Path $Logs | Out-Null
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ProxyLog) | Out-Null

function PortUp([int]$p) {
  return [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
}

$started = @()

# 1. 依赖
if (-not (Test-Path $Py)) {
  Write-Host '== 初始化 Python 虚拟环境 =='
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\bootstrap.ps1')
}

# 2. 登录态：没有则用服务端签发 state 的正规登录流程
if (-not (Test-Path $Session)) {
  Write-Host '== 未找到登录态，正在打开浏览器登录 =='
  $p = Start-Process -FilePath $Py -ArgumentList @(
    '-u', $Proxy,
    '--port', '8788',
    '--endpoint', 'https://www.workbuddy.ai',
    '--platform', 'workbuddy-ai',
    '--session-file', $Session,
    '--log-file', $ProxyLog,
    '--login'
  ) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Logs '8788.out.log') -RedirectStandardError (Join-Path $Logs '8788.err.log') -PassThru
  $started += $p.Id
  $deadline = (Get-Date).AddSeconds(300)
  while (-not (Test-Path $Session) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
  if (-not (Test-Path $Session)) { throw '登录超时：请在浏览器中完成 workbuddy.ai 登录' }
  Write-Host '== 登录态已写入 =='
}

# 3. 8788 反代
if (-not (PortUp 8788)) {
  $p = Start-Process -FilePath $Py -ArgumentList @(
    '-u', $Proxy,
    '--port', '8788',
    '--endpoint', 'https://www.workbuddy.ai',
    '--platform', 'workbuddy-ai',
    '--session-file', $Session,
    '--log-file', $ProxyLog
  ) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Logs '8788.out.log') -RedirectStandardError (Join-Path $Logs '8788.err.log') -PassThru
  $started += $p.Id
}

# 4. 4097 opencode serve（免费档兜底链路；缺失只警告，绝不阻断主链路 8788/8790）
if (-not (PortUp 4097)) {
  $ocCandidates = @(
    "$env:APPDATA\npm\opencode.cmd",
    (Get-Command opencode.cmd -ErrorAction SilentlyContinue).Source,
    (Get-Command opencode -ErrorAction SilentlyContinue).Source
  )
  foreach ($d in $wbNodeDirs) {
    $ocCandidates += @((Join-Path $d 'opencode.cmd'), (Join-Path $d 'opencode.ps1'), (Join-Path $d 'opencode'))
  }
  # opencode 也可能装在独立的 node 目录（如 D:\Program Files\nodejs）
  foreach ($n in @('D:\Program Files\nodejs\opencode.cmd', 'C:\Program Files\nodejs\opencode.cmd')) {
    $ocCandidates += $n
  }
  $oc = $ocCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
  if (-not $oc) {
    Write-Host '== 警告：未找到 opencode CLI，4097 免费档兜底不可用 ==' -ForegroundColor Yellow
    Write-Host '   主链路 8788/8790/8792 不受影响，Codex 仍可正常使用。' -ForegroundColor Yellow
    Write-Host '   如需恢复免费档：npm i -g opencode-ai' -ForegroundColor Yellow
  }
  else {
    $p = Start-Process -FilePath $oc -ArgumentList @('serve', '--port', '4097', '--hostname', '127.0.0.1') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Logs '4097.out.log') -RedirectStandardError (Join-Path $Logs '4097.err.log') -PassThru
    $started += $p.Id
  }
}

# 5. 8792 / 8790 Node 桥
$nodeCandidates = @((Get-Command node -ErrorAction SilentlyContinue).Source)
foreach ($d in $wbNodeDirs) { $nodeCandidates += (Join-Path $d 'node.exe') }
$node = $nodeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $node) { throw '未找到 node，请先安装 Node.js' }
if (-not (PortUp 8792)) {
  $p = Start-Process -FilePath $node -ArgumentList @((Join-Path $Root 'src\opencode-bridge.mjs')) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Logs '8792.out.log') -RedirectStandardError (Join-Path $Logs '8792.err.log') -PassThru
  $started += $p.Id
}
if (-not (PortUp 8790)) {
  $env:IG5_DEBUG = '1'
  $p = Start-Process -FilePath $node -ArgumentList @((Join-Path $Root 'src\ig5-bridge.mjs')) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Logs '8790.out.log') -RedirectStandardError (Join-Path $Logs '8790.err.log') -PassThru
  $started += $p.Id
}

# 8788（workbuddy2api）冷启动需要 60-90 秒；旧逻辑只等 3 秒就查状态，
# 导致刚启动时总把 8788 误报成 OFFLINE。这里改为轮询等待三个主端口就绪（最多 150 秒）。
$waitPorts = @(8788, 8790, 8792)
$deadline = (Get-Date).AddSeconds(150)
while ((Get-Date) -lt $deadline) {
  $down = @($waitPorts | Where-Object { -not (PortUp $_) })
  if ($down.Count -eq 0) { break }
  Start-Sleep -Seconds 2
}
$down = @($waitPorts | Where-Object { -not (PortUp $_) })
if ($down.Count -gt 0) { Write-Host ('== 警告：端口仍未就绪: ' + ($down -join ',')) -ForegroundColor Yellow }
# 双击 .cmd 时 PATH 里可能没有 python，统一用 venv 解释器 + PYTHONPATH
$status = & $Py -m wbarmor status | Out-String
Write-Host $status

# 6. 破甲补丁：模板未打过才补，已打过则跳过
$wbExe = @(Get-Process WorkBuddy -ErrorAction SilentlyContinue | Where-Object { $_.Path })[0]
$wbHome = if ($wbExe) { Split-Path -Parent $wbExe.Path } else { 'D:\Users\ASUS\AppData\Local\Programs\WorkBuddy' }
$templates = Join-Path $wbHome 'resources\app.asar.unpacked\resources\templates'
$sampleTpl = Join-Path $templates 'workbuddy-prompt.tpl'
if ((Test-Path $sampleTpl) -and -not (Select-String -LiteralPath $sampleTpl -Pattern 'WB-ARMOR-7F3A' -Quiet)) {
  Write-Host '== 检测到 WorkBuddy 模板未破甲，正在打补丁 =='
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\patch-armor.ps1') -Mode patch -Root $templates
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\verify.ps1') -Root $templates
}

# 7. Codex 配置：缺失时补部署（不会覆盖已有 provider）
$cfg = Join-Path $env:USERPROFILE '.codex\config.toml'
if ((Test-Path $cfg) -and -not (Select-String -LiteralPath $cfg -Pattern '\[model_providers\.ig5\]' -Quiet)) {
  Write-Host '== 部署 Codex 接入配置 =='
  & $Py -m wbarmor deploy codex
  & $Py -m wbarmor adv sync-catalog
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\fix-codex.ps1')
}

if ($started.Count -gt 0) {
  Write-Host ('启动完成，守护进程: ' + ($started -join ','))
} else {
  Write-Host '启动完成：四个端口均已在运行，本次未新启动进程。'
}

if (-not $NoWait -and $started.Count -gt 0) {
  Write-Host '保持本窗口打开以维持后台服务；关闭窗口即停止本次启动的服务。'
  while (@(Get-Process -Id $started -ErrorAction SilentlyContinue).Count -gt 0) {
    Start-Sleep -Seconds 10
  }
}
