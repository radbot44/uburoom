param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedSha256,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{7,40}$')][string]$ExpectedCommit,
  [string]$EvidenceDirectory = (Join-Path $env:LOCALAPPDATA 'uburoom-smoke-evidence'),
  [switch]$VirtualBox
)

$ErrorActionPreference = 'Stop'
$runName = 'windows-installer-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$evidence = Join-Path $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EvidenceDirectory) $runName
$result = [ordered]@{
  result = 'fail'
  stage = 'preflight'
  expectedSha256 = $ExpectedSha256.ToLowerInvariant()
  expectedCommit = $ExpectedCommit.ToLowerInvariant()
}
$exitCode = 1

try {
  New-Item -ItemType Directory -Path $evidence -Force | Out-Null
  Write-Host "Evidence: $evidence"
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $sessionId = (Get-Process -Id $PID).SessionId
  $result.user = $identity.Name
  $result.sessionId = $sessionId
  $windows = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $result.windowsBuild = "$($windows.CurrentBuildNumber).$($windows.UBR)"
  if ($sessionId -eq 0 -or !(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object SessionId -EQ $sessionId)) {
    throw 'Run this command from a signed-in Windows desktop.'
  }
  if ($identity.Groups.Value -contains 'S-1-5-32-544') {
    throw 'Use a Windows standard-user account.'
  }

  $installerFile = Get-Item -LiteralPath $Installer
  if ($installerFile.PSIsContainer -or $installerFile.Extension -ne '.exe') {
    throw 'Installer must be an existing EXE.'
  }
  $result.stage = 'hash'
  $result.installer = $installerFile.FullName
  $result.sha256 = (Get-FileHash -LiteralPath $installerFile.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($result.sha256 -ne $result.expectedSha256) { throw 'Installer SHA-256 mismatch.' }

  $result.stage = 'clean install'
  $install = Join-Path $env:LOCALAPPDATA 'Programs\uburoom'
  $state = Join-Path $env:LOCALAPPDATA 'uburoom'
  $uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{7B6F3E21-4D8A-4A5B-9C1E-6F2A8D0E5B34}_is1'
  if ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $state) -or (Test-Path -LiteralPath $uninstall)) {
    throw 'This profile already has uburoom installation or account state. Use a clean test profile.'
  }
  $installerLog = Join-Path $evidence 'installer.log'
  $process = Start-Process -FilePath $installerFile.FullName -ArgumentList @(
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/LOG="{0}"' -f $installerLog)
  ) -PassThru
  if (!$process.WaitForExit(300000)) { throw 'Installer timed out after five minutes. Inspect its log and desktop.' }
  $result.installerExitCode = $process.ExitCode
  if ($process.ExitCode -ne 0) { throw "Installer returned $($process.ExitCode). See installer.log." }
  if (!(Select-String -LiteralPath $installerLog -SimpleMatch 'Administrative install mode: No' -Quiet)) {
    throw 'Installer log did not confirm per-user, non-administrative installation.'
  }

  $result.stage = 'installed revision'
  $slot = (Get-Content -LiteralPath (Join-Path $install 'current.txt') -Raw).Trim()
  if ($slot -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]*$') { throw 'Invalid installed slot.' }
  $slotDirectory = Join-Path $install "versions\$slot"
  $manifest = Join-Path $slotDirectory 'BUILD_INFO.json'
  Copy-Item -LiteralPath $manifest -Destination $evidence
  $build = (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).uburoom
  $result.installedSlot = $slot
  $result.installedCommit = $build.commit
  if ($build.slot -ne $slot -or $build.commit -notmatch '^[0-9a-fA-F]{40}$' -or
      !$build.commit.ToLowerInvariant().StartsWith($result.expectedCommit) -or $build.dirty -ne $false) {
    throw 'Installed build manifest does not match the expected clean revision.'
  }

  $result.stage = 'setup and bundled demo'
  $node = Join-Path $slotDirectory 'runtime\node\node.exe'
  $previousNodePath = $env:NODE_PATH
  try {
    # Use the EXE's own runtime and its packaged ws/yaml modules.
    $env:NODE_PATH = Join-Path $slotDirectory 'app\node_modules'
    $options = @()
    if ($VirtualBox) {
      # The two-CPU guest has a clock drift problem with Node across multiple vCPUs.
      [Diagnostics.Process]::GetCurrentProcess().ProcessorAffinity = [IntPtr]2
      $options += '--virtualbox'
    }
    & $node (Join-Path $PSScriptRoot 'windows-installer-smoke.js') $slotDirectory $evidence @options
    if ($LASTEXITCODE -ne 0) { throw "Setup or demo check failed ($LASTEXITCODE). See browser-failure.txt." }
  } finally {
    $env:NODE_PATH = $previousNodePath
  }
  $result.result = 'pass'
  $result.stage = 'complete'
  $exitCode = 0
  Write-Host 'PASS Windows installer smoke'
} catch {
  $result.error = $_.Exception.Message
  [Console]::Error.WriteLine("FAIL ($($result.stage)) $($result.error)")
} finally {
  if (Test-Path -LiteralPath $evidence) {
    $result | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence 'result.json') -Encoding UTF8
  }
}
exit $exitCode
