#!/usr/bin/env pwsh
# Helpers for deleting temporary worktrees without letting NTFS reparse points
# redirect recursive deletion into directories outside the worktree.

function Find-WorktreeReparsePoints {
  param([Parameter(Mandatory)][string]$Root)
  $fullRoot = [IO.Path]::GetFullPath($Root)
  if (-not [IO.Directory]::Exists($fullRoot)) { throw "worktree cleanup root missing: $Root" }
  $found = New-Object System.Collections.Generic.List[object]
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($fullRoot)
  while ($stack.Count -gt 0) {
    $dir = $stack.Pop()
    $entries = @()
    try {
      $entries = @([IO.Directory]::EnumerateFileSystemEntries($dir))
    } catch {
      throw "cannot enumerate worktree cleanup path $dir : $($_.Exception.Message)"
    }
    foreach ($entry in $entries) {
      $attrs = [IO.File]::GetAttributes($entry)
      $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
      $isDirectory = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
      if ($isReparse) {
        $found.Add([pscustomobject]@{ Path = $entry; IsDirectory = $isDirectory })
      } elseif ($isDirectory) {
        $stack.Push($entry)
      }
    }
  }
  return @($found | Sort-Object { $_.Path.Length } -Descending)
}

function Remove-WorktreeReparsePoints {
  param([Parameter(Mandatory)][string]$Root)
  $points = @(Find-WorktreeReparsePoints -Root $Root)
  foreach ($point in $points) {
    $path = [string]$point.Path
    if ($point.IsDirectory) {
      $escaped = $path -replace '"', '""'
      $out = @(& cmd.exe /c "rmdir `"$escaped`"" 2>&1)
      $code = $LASTEXITCODE
      if ($code -ne 0 -or [IO.Directory]::Exists($path)) {
        throw "failed to unlink directory reparse point $path (exit $code): $(($out | Select-Object -First 2) -join ' | ')"
      }
    } else {
      [IO.File]::Delete($path)
      if ([IO.File]::Exists($path)) { throw "failed to unlink file reparse point $path" }
    }
  }
  return $points.Count
}
