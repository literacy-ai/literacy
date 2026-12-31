# PostgreSQL needs an ordinary user token. Keep the runner's desktop and
# profile for Electron, and pass only the settings needed to run the tests.
param([ValidateSet('test:native', 'test:packaged:interactive')] [string]$Suite, [string]$Child)
$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
$admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
         $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::PowerUser)
Set-Location "$PSScriptRoot/../../desktop"
if ($Child) {
  $result = 1
  try {
    if ($admin) { throw 'Runner failed to drop admin rights' }
    $settings = Get-Content "$Child.json" -Raw | ConvertFrom-Json -AsHashtable
    foreach ($name in $settings.Keys) { Set-Item "env:$name" $settings[$name] }
    & npm.cmd run $Suite *> "$Child.log"
    $result = $LASTEXITCODE
  } catch {
    $_ | Out-File "$Child.log" -Append
  } finally {
    Set-Content "$Child.exit" $result
  }
  exit $result
}
if (!$admin) {
  & npm.cmd run $Suite
  exit $LASTEXITCODE
}
$run = Join-Path $env:RUNNER_TEMP (New-Guid).Guid
$settings = @{}
foreach ($key in 'PATH','VCToolsRedistDir','DESKTOP_TEST_SCOPE','LITERACY_TEST_POSTGRES','LITERACY_UPGRADE_FROM','LITERACY_TEST_UPDATES') {
  if (Test-Path "env:$key") { $settings[$key] = (Get-Item "env:$key").Value }
}
$settings | ConvertTo-Json | Set-Content "$run.json"
# runas requires a console. Start-Process creates one and waits for the tree.
$command = 'pwsh.exe -NoProfile -File "{0}" {1} -Child "{2}"' -f $PSCommandPath,$Suite,$run
$argsList = '/trustlevel:0x20000', ('"' + $command.Replace('"','\"') + '"')
$p = Start-Process runas.exe -ArgumentList $argsList -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "Could not start non-admin tests ($($p.ExitCode))" }
Get-Content "$run.log"
if ((Get-Content "$run.exit") -ne '0') { throw "Desktop tests failed" }
