# Lists every process each CLI command starts on Windows, from the system's own process creation log.
param([Parameter(Mandatory)][string]$Work, [Parameter(Mandatory)][string[]]$Versions)
$ErrorActionPreference = 'Stop'
auditpol /set /subcategory:"{0CCE922B-69AE-11D9-BED3-505054503030}" /success:enable | Out-Null
$key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
New-Item -Path $key -Force | Out-Null
Set-ItemProperty -Path $key -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord
# The usage events' own helper has to show up here, and nothing may be sent from this machine.
Add-Content "$env:SystemRoot\System32\drivers\etc\hosts" "`n127.0.0.1 us.i.posthog.com"
Remove-Item Env:CI, Env:GITHUB_ACTIONS -ErrorAction SilentlyContinue
wevtutil sl Security /ms:268435456

function Started([datetime]$Since, [int]$Root) {
  $rows = Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4688; StartTime = $Since } -ErrorAction SilentlyContinue |
    Sort-Object RecordId | ForEach-Object {
      $x = [xml]$_.ToXml(); $d = @{}; $x.Event.EventData.Data | ForEach-Object { $d[$_.Name] = $_.'#text' }
      [pscustomobject]@{ Id = [Convert]::ToInt64($d.NewProcessId, 16); Parent = [Convert]::ToInt64($d.ProcessId, 16)
        Name = Split-Path $d.NewProcessName -Leaf; ParentName = $(if ($d.ParentProcessName) { Split-Path $d.ParentProcessName -Leaf }); Cmd = $d.CommandLine }
    }
  $tree = @{ $Root = 0 }
  foreach ($r in $rows) { if ($r.Id -eq $Root) { continue }; if ($tree.ContainsKey([int]$r.Parent)) { $tree[[int]$r.Id] = $tree[[int]$r.Parent] + 1; $r | Add-Member Depth $tree[[int]$r.Id]; $r } }
}

function Run([string]$Name, [string[]]$Arguments, [string]$Dir) {
  $since = Get-Date
  $p = Start-Process node -ArgumentList $Arguments -WorkingDirectory $Dir -PassThru -NoNewWindow -RedirectStandardOutput "$Work\out.txt" -RedirectStandardError "$Work\err.txt"
  $null = $p.Handle
  if (-not $p.WaitForExit(240000)) { Stop-Process -Id $p.Id -Force }
  Start-Sleep 4
  $list = @(Started $since $p.Id)
  Write-Host "`n### $Name exit=$($p.ExitCode) processes=$($list.Count)"
  $list | Group-Object { "$('  ' * $_.Depth)$($_.ParentName) > $($_.Name)  " + (("$($_.Cmd)" -replace '\s+', ' ') -replace '^(.{260}).*$', '$1...') } | ForEach-Object { Write-Host ("{0,3}x {1}" -f $_.Count, $_.Name) }
}

foreach ($v in $Versions) {
  $home1 = "$Work\cli-$v"; New-Item -ItemType Directory -Force $home1 | Out-Null
  Push-Location $home1; npm init -y | Out-Null; npm install "hyperframes@$v" --no-audit --no-fund 2>&1 | Select-Object -Last 1; Pop-Location
  $cli = "$home1\node_modules\hyperframes\bin\hyperframes.mjs"
  Push-Location $Work; node $cli init "film-$v" --example blank --non-interactive --skip-skills 2>&1 | Select-Object -Last 2; Pop-Location
  $dir = "$Work\film-$v"
  Copy-Item "$PSScriptRoot\..\workflows\fixtures\windows-canary.html" "$dir\index.html" -Force
  Push-Location $dir; node $cli browser ensure 2>&1 | Select-Object -Last 1; Pop-Location
  Run "$v check" @($cli, 'check', "film-$v") $Work
  Run "$v render --debug" @($cli, 'render', "film-$v", '--output', "out/film-$v.mp4", '--fps', '30', '--workers', '1', '--no-browser-gpu', '--quality', 'standard', '--debug') $Work
  Run "$v render" @($cli, 'render', "film-$v", '--output', "out/plain-$v.mp4") $Work
  Run "$v snapshot" @($cli, 'snapshot', "film-$v", '--at', '0.5') $Work
  Run "$v preview" @($cli, 'preview', '--no-open') $dir
  Run "$v preview --stop" @($cli, 'preview', '--stop') $dir
}
