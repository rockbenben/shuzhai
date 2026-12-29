# Windows 独立桌面合成探针。另开终端运行，避免把渲染器的帧间隔直接判成主线程阻塞。
[CmdletBinding(DefaultParameterSetName='Record')]
param(
  [Parameter(Mandatory)][string]$Csv,
  [Parameter(ParameterSetName='Record')][ValidateRange(1,86400)][int]$Seconds = 10830,
  [Parameter(Mandatory,ParameterSetName='Compare')][string]$ReaderLog
)
$ErrorActionPreference = 'Stop'

if ($PSCmdlet.ParameterSetName -eq 'Compare') {
  $waits = @(Import-Csv -LiteralPath $Csv | Where-Object { [int]$_.hr -eq 0 -and [long]$_.flushMs -gt 500 })
  $matched = [System.Collections.Generic.HashSet[long]]::new()
  $count = 0
  $hits = 0
  foreach ($line in Get-Content -LiteralPath $ReaderLog -Encoding utf8) {
    if (!$line.Trim()) { continue }
    $row = $line | ConvertFrom-Json
    foreach ($gap in $row.gaps) {
      if ($gap.frameMs -le 500) { continue }
      $count++
      $end = [long]$gap.at
      $start = $end - $gap.callbackMs
      $overlap = 0
      foreach ($w in $waits) {
        $until = [long]$w.unixMs
        $ms = [Math]::Min($end,$until) - [Math]::Max([long]$start,($until - [long]$w.flushMs))
        if ($ms -gt 0) {
          [void]$matched.Add($until)
          $overlap = [Math]::Max([long]$overlap,$ms)
        }
      }
      if ($overlap) { $hits++ }
      [pscustomobject]@{minute=$row.minute; unixMs=$end; frameMs=$gap.frameMs; callbackMs=$gap.callbackMs; maxOverlapMs=$overlap}
    }
  }
  Write-Host "Frames >500 ms: $count. Overlapping DwmFlush >500 ms: $hits. Distinct waits: $($matched.Count)."
  return
}

# 使用独立进程的单调时钟量等待时间。unixMs 是完成时刻，只用于对齐两份日志。
if (!('ReaderDesktopClock' -as [type])) {
  Add-Type @'
using System.Runtime.InteropServices;
public static class ReaderDesktopClock {
  [DllImport("dwmapi.dll")] public static extern int DwmFlush();
}
'@
}
$path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Csv)
$writer = [IO.StreamWriter]::new([IO.File]::Open($path,'CreateNew','Write','Read'))
try {
  $writer.WriteLine('unixMs,wakeDelay,flushMs,hr')
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $i = 0
  while ($timer.Elapsed.TotalSeconds -lt $Seconds) {
    $before = $timer.ElapsedMilliseconds
    [Threading.Thread]::Sleep(100)
    $t = $timer.ElapsedMilliseconds
    $hr = [ReaderDesktopClock]::DwmFlush()
    $now = $timer.ElapsedMilliseconds
    $writer.WriteLine(('{0},{1},{2},{3}' -f [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(), ($t-$before-100), ($now-$t), $hr))
    if (++$i % 10 -eq 0) { $writer.Flush() }
    if ($hr -ne 0) { throw "DwmFlush HRESULT: $hr" }
  }
} finally {
  $writer.Dispose()
}
