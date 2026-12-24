# The CLI's reads of Windows' process table (utils/windowsProcesses.ts), run with -File; nothing
# a call passes is run as code. identity <id>: its start as a FILETIME. parent <id>: its parent's id.
# table: `id parent start name` lines.
param([ValidateSet('identity', 'parent', 'table')][string]$Read, [string]$Target = '')
$ErrorActionPreference = 'SilentlyContinue'

function Find-Process([string]$Id) {
  if ($Id -match '^\d+$') { Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$Id)" -OperationTimeoutSec 5 }
}

switch ($Read) {
  'identity' { $process = Find-Process $Target; if ($process) { $process.CreationDate.ToFileTimeUtc() } }
  'parent' { $process = Find-Process $Target; if ($process) { $process.ParentProcessId } }
  'table' {
    Get-CimInstance Win32_Process -OperationTimeoutSec 5 | ForEach-Object {
      '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc(), $_.Name
    }
  }
}
