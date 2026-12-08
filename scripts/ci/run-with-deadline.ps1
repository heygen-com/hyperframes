# Runs a command and, if it outlives the deadline, prints the process tree it left and kills it.
# GitHub's step timeout did not fire on a hung Windows test step and the log was lost with it.
param(
  [Parameter(Mandatory)][int]$Minutes,
  [Parameter(Mandatory)][string]$Command
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $env:RUNNER_TEMP "deadline-step.log"
$null = New-Item $log -ItemType File
$child = Start-Process pwsh -ArgumentList '-NoProfile', '-Command', "$Command *>> '$log'" -PassThru -WindowStyle Hidden
$read = 0
$dumped = $false
$stop = (Get-Date).AddMinutes($Minutes)
# Out of socket buffers (one hf#8470 run): who held the TCP connections at that moment.
function Show-SocketCounts {
  Write-Host "::warning::the runner ran out of socket buffers; TCP connections by state, then by state and process:"
  $names = @{}
  Get-Process | ForEach-Object { $names[$_.Id] = $_.ProcessName }
  $tcp = Get-NetTCPConnection
  $tcp | Group-Object State | ForEach-Object { "{0,6} {1}" -f $_.Count, $_.Name }
  $tcp | Group-Object State, OwningProcess | Sort-Object Count -Descending | Select-Object -First 15 |
    ForEach-Object { "{0,6} {1} {2} ({3})" -f $_.Count, $_.Values[0], $names[[int]$_.Values[1]], $_.Values[1] }
}
function Show-NewOutput {
  $stream = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
  try {
    $null = $stream.Seek($script:read, 'Begin')
    $text = (New-Object IO.StreamReader($stream)).ReadToEnd()
    $script:read = $stream.Position
    if ($text) { [Console]::Out.Write($text) }
    if (-not $script:dumped -and $text -match 'ERR_NO_BUFFER_SPACE|ENOBUFS') {
      $script:dumped = $true
      Show-SocketCounts
    }
  } finally { $stream.Dispose() }
}
# One line a minute of the machine's memory, so the uploaded logs show how close a run gets to the runner's limit.
$memLog = Join-Path $env:RUNNER_TEMP "deadline-memory.log"
$lowest = $null
function Write-MemorySample {
  try {
    $os = Get-CimInstance Win32_OperatingSystem
    $free = [int]($os.FreePhysicalMemory / 1024); $total = [int]($os.TotalVisibleMemorySize / 1024)
    $commitFree = [int]($os.FreeVirtualMemory / 1024)
    $procs = Get-Process
    $top = $procs | Sort-Object WorkingSet64 -Descending | Select-Object -First 1
    $nodes = @($procs | Where-Object { $_.ProcessName -in 'node', 'bun' })
    $nodeMb = [int](($nodes | Measure-Object WorkingSet64 -Sum).Sum / 1MB)
    $line = "{0:HH:mm:ss}Z free {1} of {2} MB, commit free {3} MB, {4} node/bun using {5} MB, top {6} {7} MB" -f `
      (Get-Date).ToUniversalTime(), $free, $total, $commitFree, $nodes.Count, $nodeMb,
      $top.ProcessName, [int]($top.WorkingSet64 / 1MB)
    if ($null -eq $script:lowest -or $free -lt $script:lowest.Free) { $script:lowest = @{ Free = $free; Line = $line } }
  } catch { $line = "{0:HH:mm:ss}Z memory sample failed: {1}" -f (Get-Date).ToUniversalTime(), $_ }
  Add-Content -Path $memLog -Value $line
}
$nextSample = Get-Date
while (-not $child.HasExited -and (Get-Date) -lt $stop) {
  Show-NewOutput
  if ((Get-Date) -ge $nextSample) { Write-MemorySample; $nextSample = (Get-Date).AddSeconds(60) }
  Start-Sleep -Seconds 2
}
Show-NewOutput
Write-MemorySample
if ($script:lowest) { Write-Host "memory: lowest free sample: $($script:lowest.Line)" }
if ($child.HasExited) { exit $child.ExitCode }
Write-Host "::error::'$Command' ran past $Minutes minutes; process tree at the deadline:"
$table = Get-CimInstance Win32_Process
$tree = @($child.Id)
for ($i = 0; $i -lt $tree.Count; $i++) { $tree += @($table | Where-Object ParentProcessId -eq $tree[$i] | ForEach-Object ProcessId) }
$table | Where-Object { $tree -contains $_.ProcessId } |
  ForEach-Object { "{0} <- {1} {2} {3:N0}s old: {4}" -f $_.ProcessId, $_.ParentProcessId, $_.Name, ((Get-Date) - $_.CreationDate).TotalSeconds, $_.CommandLine }
taskkill /T /F /PID $child.Id | Out-Null
exit 124
