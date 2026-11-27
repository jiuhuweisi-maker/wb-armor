# 修复 Codex 桌面版更新后"打不开 / 只读数据库 / 没加载模型"
# 场景：点 Check for Updates 升到 26.1120+ 后，启动报
#       windows_runtime_framework_gate_hydration_failed: attempt to write a readonly database
# 根因：~/.codex/.codex-global-state.sqlite 残留 -journal 热日志 -> SQLite 只读；
#       更新同时把 config.toml 的默认模型重置成 catalog 里不存在的名字。
# 本脚本幂等，可重复运行；所有改动先备份。

param([switch]$NoModelReset)

$ErrorActionPreference = 'Stop'
$codexDir = Join-Path $env:USERPROFILE '.codex'
$db = Join-Path $codexDir '.codex-global-state.sqlite'
$journal = $db + '-journal'
$catalog = Join-Path $codexDir 'ig5-model-catalog.json'
$config = Join-Path $codexDir 'config.toml'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

Write-Host '=== Codex 更新后修复 ==='
Write-Host ("目录: " + $codexDir)

# 0) 如果 Codex 还在跑，先让用户退出，避免边写边删
$running = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe' OR Name='Codex.exe'" -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  Write-Host '检测到 Codex 正在运行。请先完全退出 Codex（托盘图标退出），再运行本脚本。' -ForegroundColor Yellow
  Write-Host '（正在运行的进程会重新写 journal，此时清理无效。）' -ForegroundColor Yellow
  exit 1
}

# 1) 陈旧 journal：备份后删除
Write-Host ''
Write-Host '[1/3] 清理陈旧 SQLite journal'
if (Test-Path $journal) {
  $size = (Get-Item $journal -Force).Length
  $bak = $journal + '.bak-fix-' + $stamp
  Copy-Item -LiteralPath $journal -Destination $bak -Force
  Remove-Item -LiteralPath $journal -Force
  Write-Host ("   已备份 -> " + $bak + " (" + $size + " bytes)")
  Write-Host '   已删除陈旧 journal'
}
else {
  Write-Host '   没有陈旧 journal，跳过'
}

# 2) 沙箱组写权限（更新后新版本会写 .codex 下的库）
Write-Host ''
Write-Host '[2/3] 修复 CodexSandboxUsers 写权限'
$group = $env:COMPUTERNAME + '\CodexSandboxUsers'
if (Test-Path $codexDir) {
  & icacls $codexDir /grant "${group}:(OI)(CI)M" | Out-Null
  Get-ChildItem $codexDir -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '\.(sqlite|db)(-journal|-wal|-shm)?$' } |
    ForEach-Object { & icacls $_.FullName /grant "${group}:M" | Out-Null }
  $acl = (Get-Acl $codexDir).Access | Where-Object { $_.IdentityReference -like '*CodexSandbox*' }
  if ($acl) { Write-Host ('   ' + $acl[0].IdentityReference + ' : ' + $acl[0].FileSystemRights) }
  else { Write-Host '   未找到 CodexSandboxUsers 组（本机可能没有沙箱账户），跳过' }
}

# 3) 默认模型：被更新重置成 catalog 里不存在的名字时回退
Write-Host ''
Write-Host '[3/3] 校验默认模型'
if ($NoModelReset) {
  Write-Host '   按参数跳过（-NoModelReset）'
}
elseif ((Test-Path $config) -and (Test-Path $catalog)) {
  $cfgText = [IO.File]::ReadAllText($config, [Text.Encoding]::UTF8)
  $catText = [IO.File]::ReadAllText($catalog, [Text.Encoding]::UTF8)
  try {
    $cat = $catText | ConvertFrom-Json
    $slugs = @($cat.models | ForEach-Object { $_.slug })
    $m = [regex]::Match($cfgText, '(?m)^\s*model\s*=\s*"([^"]+)"')
    if ($m.Success) {
      $current = $m.Groups[1].Value
      if ($slugs -contains $current) {
        Write-Host ("   当前模型 " + $current + " 有效，无需修改")
      }
      else {
        $fallback = 'deepseek-v4.1-flash-sg'
        if ($slugs -notcontains $fallback) { $fallback = $slugs[0] }
        $bakCfg = $config + '.bak-fix-' + $stamp
        Copy-Item -LiteralPath $config -Destination $bakCfg -Force
        $newText = $cfgText.Replace(('model = "' + $current + '"'), ('model = "' + $fallback + '"'))
        [IO.File]::WriteAllText($config, $newText, (New-Object Text.UTF8Encoding($false)))
        Write-Host ("   失效模型 " + $current + " -> " + $fallback)
        Write-Host ("   原配置备份 -> " + $bakCfg)
      }
    }
    else { Write-Host '   config.toml 里没有 model 行，跳过' }
  }
  catch {
    Write-Host ("   catalog/config 解析失败，跳过模型修复: " + $_.Exception.Message) -ForegroundColor Yellow
  }
}
else { Write-Host '   缺少 config.toml 或 catalog，跳过' }

Write-Host ''
Write-Host '=== 完成 ==='
Write-Host '现在启动 Codex 验证：应不再弹 readonly database 错误，模型列表正常加载。'
Write-Host '若仍报错，请把日志目录里最新的 *.log 发出来：'
Write-Host '  %LOCALAPPDATA%\Packages\OpenAI.Codex_2p2nqsd0c76g0\LocalCache\Local\Codex\Logs'
