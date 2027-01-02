#Requires -Version 7.4
# Run only on a trusted Windows worker with a disposable, powered-off VirtualBox guest.
# The snapshot auto-signs in a standard user. Its Startup folder launches
# powershell.exe -NoProfile -ExecutionPolicy Bypass -File \\VBoxSvr\uburoom-smoke\guest-entry.ps1
# when the auto-mounted share is available. No host credentials go into the guest.
param(
  [Parameter(Mandatory)][string]$Assets,
  [Parameter(Mandatory)][ValidatePattern('^v\d+\.\d+\.\d+$')][string]$Baseline,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
  [string]$VmName = 'uburoom-rc2-clean',
  [string]$SnapshotName = 'clean-smoke-ready',
  [string]$Report = 'releases/windows-rehearsal.json'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repo = 'radbot44/uburoom'
$manifest = Get-Content -LiteralPath (Join-Path $Assets 'uburoom-update.json') -Raw | ConvertFrom-Json
if ($manifest.format -ne 1 -or $manifest.commit -cne $Commit -or $manifest.version -notmatch '^\d+\.\d+\.\d+$' -or
    [version]$manifest.version -le [version]$Baseline.Substring(1)) {
  throw 'Expected a stable candidate newer than the baseline at the selected commit.'
}
$slot = "$($manifest.version)-g$($Commit.Substring(0, 7))"
$installer = "uburoom-$slot-setup.exe"
$portable = "uburoom-$slot-win-x64.zip"
$vbox = (Get-Command VBoxManage.exe -ErrorAction SilentlyContinue).Source
if (!$vbox) { $vbox = Join-Path $env:ProgramFiles 'Oracle\VirtualBox\VBoxManage.exe' }
function Get-GuestState {
  (& $vbox showvminfo $VmName --machinereadable | Select-String '^VMState=').Line
}
if ((Get-GuestState) -ne 'VMState="poweroff"') { throw 'The disposable VM must start powered off.' }

$staging = [IO.Directory]::CreateTempSubdirectory('uburoom-release-')
$root = $staging.FullName
$reportPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Report)
$hashes = @{}

function Invoke-Rehearsal([string]$Mode, [int]$Minutes) {
  $share = Join-Path $root $Mode
  $scripts = Join-Path $share 'scripts'
  New-Item -ItemType Directory -Path "$scripts\lib","$scripts\release" | Out-Null
  Copy-Item -LiteralPath "$PSScriptRoot\windows-guest.ps1" -Destination "$share\guest-entry.ps1"
  $names = @($installer)
  if ($Mode -eq 'clean') {
    Copy-Item -LiteralPath "$PSScriptRoot\..\windows-installer-smoke.ps1","$PSScriptRoot\..\windows-installer-smoke.js" -Destination $scripts
    Copy-Item -LiteralPath "$PSScriptRoot\..\lib\playback-browser.js" -Destination "$scripts\lib"
  } else {
    $names += @('baseline.exe','baseline.zip',$portable,'uburoom-update.json')
    Copy-Item -LiteralPath "$PSScriptRoot\fixture.js","$PSScriptRoot\windows-feed.js" -Destination "$scripts\release"
  }
  foreach ($name in $names) { Copy-Item -LiteralPath (Join-Path $root $name) -Destination $share }
  @{
    mode = $Mode; commit = $Commit; baseline = $Baseline.Substring(1); previous = $previous
    version = $manifest.version; installer = $installer; portable = $portable; files = $names; hashes = $hashes
  } | ConvertTo-Json | Set-Content -LiteralPath "$share\plan.json"

  if ((Get-GuestState) -ne 'VMState="poweroff"') { throw 'Test VM is busy.' }
  & $vbox snapshot $VmName restore $SnapshotName | Out-Host
  try {
    # Remap only this disposable snapshot's test share, never expose the checkout.
    if (& $vbox showvminfo $VmName --machinereadable | Select-String '^SharedFolderNameMachineMapping\d+="uburoom-smoke"') {
      & $vbox sharedfolder remove $VmName --name uburoom-smoke | Out-Host
    }
    & $vbox sharedfolder add $VmName --name uburoom-smoke --hostpath $share --automount --auto-mount-point 'S:' | Out-Host
    # Edge playback needs two CPUs. The upgrade guest runs only Setup and
    # Node. Use one virtual clock there because pinning the test process
    # alone still allowed multi-minute guest heartbeat stalls under NEM.
    $cpus = if ($Mode -eq 'clean') { 2 } else { 1 }
    & $vbox modifyvm $VmName --cpus $cpus --cableconnected1 off | Out-Host
    & $vbox startvm $VmName --type headless | Out-Host
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $last = 'waiting for the standard-user Startup script'
    while (!(Test-Path -LiteralPath "$share\result.json")) {
      if ($clock.Elapsed.TotalMinutes -ge $Minutes) { throw "Windows $Mode timed out at '$last'." }
      # Under Windows hypervisor load the guest clock can lag the host by several minutes at login.
      if ($clock.Elapsed.TotalMinutes -ge 12 -and !(Test-Path -LiteralPath "$share\entered")) {
        throw 'Guest did not start. Verify auto-logon, Guest Additions and the uburoom-smoke Startup command.'
      }
      if ((Get-GuestState) -ne 'VMState="running"') { throw "Windows $Mode stopped at '$last'." }
      if (Test-Path -LiteralPath "$share\progress.txt") {
        $progress = Get-Content -LiteralPath "$share\progress.txt" -ErrorAction SilentlyContinue
        if ($progress -and $progress -ne $last) { Write-Host "Windows $Mode - $progress"; $last = $progress }
      }
      Start-Sleep -Seconds 5
    }
    $result = Get-Content -LiteralPath "$share\result.json" -Raw | ConvertFrom-Json
    if ($result.result -ne 'pass' -or $result.commit -cne $Commit -or $result.mode -ne $Mode -or
        ($Mode -eq 'clean' -and $result.frames -lt 5) -or
        ($Mode -eq 'upgrade' -and (!$result.installer.rollback -or !$result.portable.rollback))) {
      throw "Windows $Mode failed at '$last'. $($result.error)"
    }
    return $result
  } finally {
    if ((Get-GuestState) -eq 'VMState="running"') { & $vbox controlvm $VmName poweroff | Out-Host }
    & $vbox snapshot $VmName restore $SnapshotName | Out-Host
  }
}

try {
  foreach ($file in $installer,$portable,'uburoom-update.json') {
    $hashes[$file] = (Get-FileHash -LiteralPath (Join-Path $Assets $file)).Hash
    Copy-Item -LiteralPath (Join-Path $Assets $file) -Destination $root
  }
  $release = gh release view $Baseline --repo $repo --json tagName,isDraft,isPrerelease,assets | ConvertFrom-Json
  if ($release.isDraft -or $release.isPrerelease -or $release.tagName -cne $Baseline) { throw 'Invalid stable baseline.' }
  $previous = gh api "repos/$repo/commits/$Baseline" --jq .sha
  if ($previous -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid baseline commit.' }
  $oldSlot = "$($Baseline.Substring(1))-g$($previous.Substring(0,7))"
  foreach ($suffix in 'setup.exe','win-x64.zip') {
    $name = "uburoom-$oldSlot-$suffix"
    $asset = @($release.assets | Where-Object name -CEQ $name)
    if ($asset.Count -ne 1 -or $asset[0].digest -notmatch '^sha256:[a-f0-9]{64}$') { throw "Missing verified $name" }
    $file = 'baseline' + [IO.Path]::GetExtension($name)
    gh release download $Baseline --repo $repo --pattern $name --output (Join-Path $root $file)
    $hashes[$file] = (Get-FileHash -LiteralPath (Join-Path $root $file)).Hash
    if ("sha256:$($hashes[$file])" -ne $asset[0].digest) { throw "Digest mismatch for $name" }
  }
  $clean = Invoke-Rehearsal clean 22
  $upgrade = Invoke-Rehearsal upgrade 42
  [IO.Directory]::CreateDirectory((Split-Path -Parent $reportPath)) | Out-Null
  @{
    commit = $Commit; baseline = $Baseline; slot = $slot; hashes = $hashes
    clean = $clean; upgrade = $upgrade
  } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $reportPath
  Write-Host "PASS Windows fresh install, playback, installer and portable upgrades, rollback and sign-in ($slot)."
} finally {
  # Delete only the dedicated temporary staging root, never a link or a user-supplied path.
  if ($staging.Parent.FullName -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
      $staging.Name.StartsWith('uburoom-release-') -and (Resolve-Path -LiteralPath $root).Path -eq $root -and
      !(Get-Item -LiteralPath $root).LinkType -and !(Get-ChildItem -LiteralPath $root -Recurse -Force -Attributes ReparsePoint)) {
    Remove-Item -LiteralPath $root -Recurse -Force
  }
}
