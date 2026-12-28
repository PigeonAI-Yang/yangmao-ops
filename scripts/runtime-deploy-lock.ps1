#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Shared runtime deploy lock for yangmao-ops production runtime mutations.
  Dot-sourced by both scripts/auto-update-runtime.ps1 and scripts/deploy-runtime.ps1
  so manual deploys and the auto-updater serialize on the exact same lock file
  ($RuntimeRoot/auto-update.lock) with the same exclusive FileShare.None mechanism.

  Callers choose the wait policy:
    - auto-update passes -TimeoutSeconds 0 and treats Acquired=$false as SKIP.
    - deploy-runtime passes -TimeoutSeconds N and throws after the timeout.
#>

function Get-RuntimeDeployLockPath {
  param([Parameter(Mandatory)][string]$RuntimeRoot)
  return (Join-Path $RuntimeRoot 'auto-update.lock')
}

function Enter-RuntimeDeployLock {
  param(
    [Parameter(Mandatory)][string]$RuntimeRoot,
    [int]$TimeoutSeconds = 0,
    [string]$Owner = 'deploy-runtime'
  )
  $lockPath = Get-RuntimeDeployLockPath -RuntimeRoot $RuntimeRoot
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $lockPath) | Out-Null
  $startedAt = Get-Date
  $deadline = $startedAt.AddSeconds([Math]::Max(0, $TimeoutSeconds))
  while ($true) {
    try {
      $stream = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
      try {
        $stamp = [Text.Encoding]::UTF8.GetBytes(("owner={0} pid={1} acquired_at={2}`n" -f $Owner, $PID, [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')))
        $stream.SetLength(0)
        $stream.Write($stamp, 0, $stamp.Length)
        $stream.Flush()
      } catch {
        # The exclusive handle is what matters; the diagnostic stamp is best effort.
      }
      return [pscustomobject]@{
        Acquired = $true
        Path = $lockPath
        Owner = $Owner
        Stream = $stream
        WaitedMilliseconds = [int]((Get-Date) - $startedAt).TotalMilliseconds
      }
    } catch [IO.IOException] {
      if ((Get-Date) -ge $deadline) {
        if ($TimeoutSeconds -le 0) {
          return [pscustomobject]@{
            Acquired = $false
            Path = $lockPath
            Owner = $Owner
            Stream = $null
            WaitedMilliseconds = [int]((Get-Date) - $startedAt).TotalMilliseconds
          }
        }
        throw "Timed out after ${TimeoutSeconds}s waiting for runtime deploy lock: $lockPath (held by another deploy-runtime.ps1 or auto-update-runtime.ps1 run)"
      }
      Start-Sleep -Milliseconds 250
    }
  }
}

function Exit-RuntimeDeployLock {
  param($Lock)
  if ($null -eq $Lock) { return }
  if ($Lock.Stream) {
    try {
      $Lock.Stream.SetLength(0)
      $Lock.Stream.Flush()
    } catch {}
    try {
      $Lock.Stream.Dispose()
    } catch {}
    $Lock.Stream = $null
  }
}
