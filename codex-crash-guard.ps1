# Codex 启动竞态自动恢复守护
# 官方已知 bug（issue #62722 / #62918）：关闭后立刻重开时，本地 app-server 尚未就绪，
# 渲染进程抢先调用 createAppHost -> getConnection('local') 抛错，主进程弹窗并退出。
# 该 bug 在 MSIX 签名包内，无法在不破坏签名的前提下改源码；且进程注入被 MSIX 隔离。
# 本守护不改任何应用文件，仅监控 Codex 生命周期：
#   1) 若捕获到 Sentry 原生错误弹窗 -> 立即关闭并重启
#   2) 若 Codex 启动后 3 秒内异常退出（竞态窗口 0.2-3s）-> 自动重启
# 官方证实第二次启动正常，故自动重启即可恢复。最多 5 分钟内重启 3 次，避免死循环。
param([int]$MaxSeconds = 0)   # >0 时跑够秒数自动退出，仅供自检；默认 0 = 无限守护

$ErrorActionPreference = 'SilentlyContinue'

$log = 'D:\pojia\wb-armor\codex-guard.log'
$recentRestarts = New-Object 'System.Collections.Generic.List[datetime]'
$watching = $false
$startTime = $null
$dialogTitle = 'A JavaScript error occurred in the main process'

function Write-GuardLog {
  param([string]$msg)
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $line = '[' + $ts + '] ' + $msg
  Add-Content -Path $log -Value $line -Encoding UTF8
}

function Restart-Codex {
  $now = Get-Date
  while ($recentRestarts.Count -gt 0 -and ($now - $recentRestarts[0]).TotalMinutes -gt 5) {
    $recentRestarts.RemoveAt(0)
  }
  if ($recentRestarts.Count -ge 3) {
    Write-GuardLog 'restart rate limit reached (3 in 5 min), skip'
    return
  }
  Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Seconds 3
  $alias = (Get-Command chatgpt-desktop.exe -ErrorAction SilentlyContinue).Source
  if ($alias) {
    $recentRestarts.Add($now)
    Start-Process -FilePath $alias
    Write-GuardLog 'restarted codex via alias'
  } else {
    Write-GuardLog 'alias chatgpt-desktop.exe not found'
  }
}

Write-GuardLog 'guard started'

$guardDeadline = $null
if ($MaxSeconds -gt 0) { $guardDeadline = (Get-Date).AddSeconds($MaxSeconds) }

while ($true) {
  if ($guardDeadline -ne $null -and (Get-Date) -ge $guardDeadline) {
    Write-GuardLog 'self-test window elapsed, exiting'
    break
  }
  # 单次迭代的异常不应导致守护进程退出；记日志后继续下一轮
  try {
    $procs = @(Get-Process -Name 'ChatGPT' -ErrorAction SilentlyContinue | Where-Object { $_ -ne $null })

    $dialogProc = $null
    foreach ($p in $procs) {
      if ($p.MainWindowTitle -like ('*' + $dialogTitle + '*')) {
        $dialogProc = $p
        break
      }
    }

    if ($dialogProc -ne $null) {
      Write-GuardLog ('detected crash dialog on pid=' + $dialogProc.Id)
      $dialogProc.CloseMainWindow() | Out-Null
      $watching = $false
      Start-Sleep -Seconds 2
      Restart-Codex
    }
    elseif ($procs.Count -gt 0 -and $watching -eq $false) {
      $watching = $true
      $startTime = Get-Date
      Write-GuardLog 'codex started, watching for early exit'
    }
    elseif ($procs.Count -eq 0 -and $watching -eq $true) {
      $dur = ((Get-Date) - $startTime).TotalSeconds
      $watching = $false
      if ($dur -lt 3) {
        Write-GuardLog ('codex exited within ' + [math]::Round($dur,1) + 's - likely startup race, restarting')
        Restart-Codex
      } else {
        Write-GuardLog ('codex exited after ' + [math]::Round($dur,1) + 's - normal')
      }
    }
  }
  catch {
    Write-GuardLog ('iteration error: ' + $_.Exception.Message)
  }

  Start-Sleep -Milliseconds 500
}
