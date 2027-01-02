# Runs only inside the disposable desktop guest, as guest-entry.ps1 on the share.
# Use Windows PowerShell 5.1 syntax. Return a small summary without paths or profile data.
$ErrorActionPreference = 'Stop'
$share = $PSScriptRoot
# A Startup shim may copy this entry point to the guest's local temp directory.
if (!(Test-Path -LiteralPath "$share\plan.json")) { $share = '\\VBoxSvr\uburoom-smoke' }
if (!(Test-Path -LiteralPath "$share\plan.json")) { throw 'Missing release plan on the VM share.' }
if (Test-Path -LiteralPath "$share\entered") { exit 0 }
New-Item -ItemType File -Path "$share\entered" | Out-Null
$work = Join-Path $env:TEMP ('ubu-' + [guid]::NewGuid().ToString('N').Substring(0, 10))
$summary = [ordered]@{ result = 'fail' }

function Set-Stage([string]$stage) {
  Set-Content -LiteralPath "$share\progress.txt" -Value $stage
}

function Install-Build([string]$File, [string]$Label) {
  Set-Stage "Installer $Label"
  $log = "$work\$Label.log"
  $job = Start-Process -FilePath "$work\$File" -ArgumentList @(
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/LOG="{0}"' -f $log)
  ) -WindowStyle Hidden -PassThru
  if (!$job.WaitForExit(600000)) { throw "$Label installer timed out after ten minutes." }
  if ($job.ExitCode -ne 0) {
    $detail = Get-Content -LiteralPath $log -Tail 24 -ErrorAction SilentlyContinue
    throw "$Label installer exited with code $($job.ExitCode). $($detail -join [Environment]::NewLine)"
  }
  if (!(Select-String -LiteralPath $log -SimpleMatch 'Administrative install mode: No' -Quiet)) {
    throw 'Expected a per-user installation.'
  }
  if ($Label -eq 'upgrade' -and !(Select-String -LiteralPath $log -SimpleMatch '--quit exited with code 0' -Quiet)) {
    throw 'Setup did not confirm that the tray exited.'
  }
}

function Get-Slot([string]$Expected) {
  $slot = (Get-Content -LiteralPath "$install\current.txt" -Raw).Trim()
  if ($slot -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]*$') { throw 'Invalid installed slot.' }
  $directory = "$install\versions\$slot"
  $info = (Get-Content -LiteralPath "$directory\BUILD_INFO.json" -Raw | ConvertFrom-Json).uburoom
  if ($info.slot -cne $slot -or $info.commit -cne $Expected -or $info.dirty -ne $false) {
    throw 'Installed build does not match the expected revision.'
  }
  return $directory
}

function Invoke-Fixture([string]$Slot, [string]$Operation) {
  Set-Stage "$kind $Operation ($(Split-Path -Leaf $Slot))"
  # PowerShell 5.1 treats redirected Node warnings as errors under Stop.
  $stderr = "$work\fixture-stderr.txt"
  $ErrorActionPreference = 'Continue'
  $raw = & "$Slot\runtime\node\node.exe" "$work\scripts\release\fixture.js" $Operation "$Slot\app" $config 15892 2> $stderr
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -ne 0) { throw "$kind fixture failed ($Operation). $(Get-Content $stderr -Tail 12)" }
  return ($raw | ConvertFrom-Json)
}

function Test-Login([string]$Slot, [string]$Version) {
  $account = Invoke-Fixture $Slot login
  if ($account.version -ne $Version -or !$account.signedIn -or !$account.backup) { throw 'Sign-in or backup failed.' }
}

function Stop-Tray {
  $job = Start-Process -FilePath $tray -ArgumentList '--quit' -WindowStyle Hidden -PassThru
  if (!$job.WaitForExit(90000) -or $job.ExitCode -ne 0) { throw 'Tray did not exit.' }
}

function Compare-Fixture($Expected, $Actual) {
  foreach ($name in 'account','key','encrypted','tls','room','roomName','order','bookmark','yaml') {
    if ($null -eq $Expected.$name -or
        (ConvertTo-Json -InputObject $Expected.$name -Depth 6 -Compress) -cne
        (ConvertTo-Json -InputObject $Actual.$name -Depth 6 -Compress)) {
      throw "Upgrade or rollback changed $name."
    }
  }
}

function Test-Upgrade([string]$kind, [string]$install) {
  $tray = "$install\uburoom-tray.exe"
  $config = "$install\config\config.yaml"
  $backup = "$work\$kind-backup"
  Set-Stage "$kind baseline"
  if (Test-Path -LiteralPath $install) { throw 'The fixture requires a clean profile.' }
  if ($kind -eq 'installer') { Install-Build baseline.exe baseline }
  else { [IO.Compression.ZipFile]::ExtractToDirectory("$work\baseline.zip", $install) }
  $old = Get-Slot $plan.previous
  $before = Invoke-Fixture $old seed
  Start-Process -FilePath $tray -ArgumentList '--no-browser' -WindowStyle Hidden
  Test-Login $old $plan.baseline
  Stop-Tray
  Copy-Item -LiteralPath "$install\config" -Destination $backup -Recurse
  Start-Process -FilePath $tray -ArgumentList '--no-browser' -WindowStyle Hidden
  Test-Login $old $plan.baseline

  if ($kind -eq 'installer') {
    Install-Build $plan.installer upgrade
    # Setup launches bootstrap asynchronously. Allow the migration to finish before checking health.
    $deadline = (Get-Date).AddSeconds(180)
    do {
      Start-Sleep -Seconds 2
      $busy = (Test-Path -LiteralPath "$install\update-recovery.json") -or (Test-Path -LiteralPath "$install\update-owner.lock")
    } while ($busy -and (Get-Date) -lt $deadline)
    if ($busy -or (Test-Path -LiteralPath "$install\update-bootstrap.log")) { throw 'Installer bootstrap failed.' }
  } else {
    Set-Stage 'Portable managed upgrade'
    $ErrorActionPreference = 'Continue'
    & "$old\runtime\node\node.exe" --require "$work\scripts\release\windows-feed.js" "$old\app\scripts\update-windows.js" $plan.version $config 2> "$work\update-stderr.txt"
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0) { throw "Managed update failed. $(Get-Content "$work\update-stderr.txt" -Tail 12)" }
  }

  $new = Get-Slot $plan.commit
  if ($old -eq $new -or !(Test-Path -LiteralPath $old)) { throw 'Expected a new slot and retained old slot.' }
  Test-Login $new $plan.version
  Stop-Tray
  $after = Invoke-Fixture $new inspect
  Compare-Fixture $before $after

  # Restore only the matched, stopped fixture state. Keep the original credential key.
  Set-Stage "$kind rollback"
  Move-Item -LiteralPath "$install\config" -Destination "$work\$kind-upgraded"
  if ($kind -eq 'installer') { Install-Build baseline.exe rollback }
  else {
    Move-Item -LiteralPath $install -Destination "$work\previous-portable"
    [IO.Compression.ZipFile]::ExtractToDirectory("$work\baseline.zip", $install)
  }
  Copy-Item -LiteralPath $backup -Destination "$install\config" -Recurse
  $restored = Get-Slot $plan.previous
  $state = Invoke-Fixture $restored inspect
  Compare-Fixture $before $state
  if ($state.schema -ne $before.schema) { throw 'Failed to restore the baseline schema.' }
  Start-Process -FilePath $tray -ArgumentList '--no-browser' -WindowStyle Hidden
  Test-Login $restored $plan.baseline
  Stop-Tray
  $summary[$kind] = @{ fromSchema = $before.schema; toSchema = $after.schema; rollback = $true }
}

try {
  Set-Stage 'Windows desktop preflight'
  $session = (Get-Process -Id $PID).SessionId
  if (!$session -or ![Environment]::UserInteractive -or
      !(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object SessionId -EQ $session) -or
      [Security.Principal.WindowsIdentity]::GetCurrent().Groups.Value -contains 'S-1-5-32-544') {
    throw 'An interactive standard-user desktop is required.'
  }
  if ((Test-Path -LiteralPath "$env:LOCALAPPDATA\uburoom") -or
      (Test-Path -LiteralPath "$env:LOCALAPPDATA\Programs\uburoom") -or
      (Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{7B6F3E21-4D8A-4A5B-9C1E-6F2A8D0E5B34}_is1')) {
    throw 'A clean snapshot is required.'
  }
  $windows = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $summary.windowsBuild = "$($windows.CurrentBuildNumber).$($windows.UBR)"
  $plan = Get-Content -LiteralPath "$share\plan.json" -Raw | ConvertFrom-Json
  $summary.commit = $plan.commit
  $summary.mode = $plan.mode
  New-Item -ItemType Directory -Path $work | Out-Null
  Copy-Item -LiteralPath "$share\plan.json" -Destination $work
  Copy-Item -LiteralPath "$share\scripts" -Destination $work -Recurse
  foreach ($file in $plan.files) {
    Set-Stage "Verify $file"
    Copy-Item -LiteralPath "$share\$file" -Destination $work
    if ((Get-FileHash -LiteralPath "$work\$file").Hash -ne $plan.hashes.$file) { throw 'Guest digest mismatch.' }
  }

  if ($plan.mode -eq 'clean') {
    Set-Stage 'Install, first-run setup and Edge playback'
    $hash = $plan.hashes.($plan.installer)
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\scripts\windows-installer-smoke.ps1" -Installer "$work\$($plan.installer)" -ExpectedSha256 $hash -ExpectedCommit $plan.commit -EvidenceDirectory "$work\out" -VirtualBox
    $check = Get-Content "$work\out\*\result.json" -Raw | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $check.result -ne 'pass') {
      $detail = Get-Content "$work\out\*\browser-failure.txt" -Raw -ErrorAction SilentlyContinue
      if (!$detail) { $detail = $check.error }
      throw "Windows smoke failed at $($check.stage). $detail"
    }
    $playback = Get-Content "$work\out\*\playback.json" -Raw | ConvertFrom-Json
    $summary.browser = $playback.browserVersion
    $summary.frames = $playback.after.decodedFrames - $playback.before.decodedFrames
    if ($summary.frames -lt 5) { throw 'Bundled demo did not decode.' }
  } elseif ($plan.mode -eq 'upgrade') {
    [Diagnostics.Process]::GetCurrentProcess().ProcessorAffinity = [IntPtr]2
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Test-Upgrade installer "$env:LOCALAPPDATA\Programs\uburoom"
    $env:LOCALAPPDATA = (New-Item -ItemType Directory "$work\profile").FullName
    Test-Upgrade portable "$work\portable uburoom"
  } else { throw 'Unknown test mode.' }
  $summary.result = 'pass'
} catch {
  $summary.error = $_.Exception.Message.Replace($work, '[fixture]').Replace($env:USERPROFILE, '[profile]')
} finally {
  $summary | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$share\result.tmp" -Encoding UTF8
  Rename-Item -LiteralPath "$share\result.tmp" -NewName 'result.json'
}
