# Windows PowerShell 5.1+, x64. Default mode never installs anything.
param([switch]$DisposableVM, [string]$Bundle = "$PSScriptRoot\..\target\release\bundle\nsis", [string]$ProbeDir)
$ErrorActionPreference = 'Stop'
$setup = 'TG Downloader_0.1.0_x64-setup.exe'
$files = @($setup,'tg-downloader.exe','tdl-rust.exe','FIRST-RUN.md','licenses/tmd-grammers/LICENSE','licenses/tmd-grammers/LICENSE-MIT','licenses/tmd-grammers/LICENSE-APACHE')
$files += 'licenses/THIRD-PARTY.txt'
$payload = $files[1..($files.Count - 1)]
$hashes = @{}
foreach ($line in (Get-Content -LiteralPath "$Bundle\SHA256SUMS")) {
    if ($line -notmatch '^([a-f0-9]{64}) [ *](.+)$' -or $files -cnotcontains $Matches[2] -or $hashes.ContainsKey($Matches[2])) { throw 'Invalid manifest' }
    $hashes[$Matches[2]] = $Matches[1]
}
if ($hashes.Count -ne $files.Count) { throw 'Incomplete manifest' }
function Verify($base,$file) {
    if ((Get-FileHash -LiteralPath "$base\$file" -Algorithm SHA256).Hash -ne $hashes[$file]) { throw "Mismatch: $file" }
    "PASS SHA256 $file"
}
Verify $Bundle $setup
if ($ProbeDir) {
    $probe = Join-Path $ProbeDir 'installer-probe-0.1.1.exe'
    $lines = @(Get-Content -LiteralPath "$ProbeDir\PROBE-SHA256SUMS")
    if ($lines.Count -ne 2 -or $lines[0] -cnotmatch '^([a-f0-9]{64})  installer-probe-0\.1\.1\.exe$') { throw 'Invalid probe manifest' }
    if ((Get-FileHash -LiteralPath $probe).Hash -ne $Matches[1]) { throw 'Probe mismatch' }
    if ($lines[1] -cnotmatch '^([a-f0-9]{64})  FIRST-RUN\.md$') { throw 'Invalid probe guide' }
    $probeGuide = $Matches[1]
    $baseGuide = $hashes['FIRST-RUN.md']
    if ($probeGuide -eq $baseGuide) { throw 'Probe must replace the guide' }
    if ((Get-Item -LiteralPath $probe).VersionInfo.FileVersion -ne '0.1.1' -or (Get-Item -LiteralPath "$Bundle\$setup").VersionInfo.FileVersion -ne '0.1.0') { throw 'Unexpected installer versions' }
    'PASS installer versions 0.1.0 and 0.1.1, probe SHA256 and distinct guide hashes'
}
if (!$DisposableVM) {
    foreach ($file in $payload) { Verify "$PSScriptRoot\..\target\release" $file }
    'Preflight only: no installation.'
    return
}
if (![Environment]::Is64BitProcess) { throw 'Use x64 PowerShell' }
$dir = "$env:LOCALAPPDATA\TG Downloader"
$key = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\TG Downloader'
foreach ($path in @($dir,"HKCU:\$key","HKLM:\$key",'HKCU:\Software\tgdownloader\TG Downloader',"$env:APPDATA\app.tgdownloader.desktop","$env:LOCALAPPDATA\app.tgdownloader.desktop")) {
    if (Test-Path -LiteralPath $path) { throw 'Existing install or user data: restore clean VM snapshot' }
}
if (Get-Process -Name tg-downloader,tdl-rust -ErrorAction SilentlyContinue) { throw 'Existing app or engine' }
foreach ($cmd in @(Get-Command node.exe,python.exe,python3.exe,py.exe -ErrorAction SilentlyContinue)) {
    if ($cmd.Source -notlike '*\Microsoft\WindowsApps\*') { throw 'Development runtime on PATH' }
}
function RunSetup($exe) {
    $proc = Start-Process -FilePath $exe -ArgumentList '/S' -PassThru
    if (!$proc.WaitForExit(300000) -or $proc.ExitCode -ne 0) { throw 'Installer timeout or error' }
}
$media = New-Item -ItemType Directory -Path "$env:USERPROFILE\media-$([guid]::NewGuid())"
$sample = Join-Path $media.FullName 'preserve.gif'
[IO.File]::WriteAllBytes($sample,[Convert]::FromBase64String('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='))
$before = (Get-FileHash $sample).Hash
RunSetup "$Bundle\$setup"
function CheckInstalled($version) {
    $registered = (Get-ItemProperty -LiteralPath "HKCU:\$key" -Name DisplayVersion).DisplayVersion
    if ($registered -ne $version) { throw "Expected installed version $version" }
    foreach ($file in $payload) { Verify $dir $file }
    if ((Get-FileHash -LiteralPath $sample).Hash -ne $before) { throw 'External media changed' }
    "PASS installed version $version and external media"
}
CheckInstalled '0.1.0'
$app = Start-Process -FilePath "$dir\tg-downloader.exe" -PassThru
for ($i=0; $i -lt 60; $i++) {
    $app.Refresh()
    if ($app.HasExited) { throw 'Early desktop exit' }
    if ($app.MainWindowHandle -ne 0 -and $app.Responding) { break }
    Start-Sleep -Milliseconds 500
}
if ($i -eq 60) { throw 'No responsive desktop window' }
"Select the following media folder in the wizard: $media"
if ((Read-Host 'Confirm rendered UI and directory selection; exit via tray then enter EXITED') -cne 'EXITED' -or !$app.WaitForExit(15000)) { throw 'Desktop not confirmed' }
if ($ProbeDir) {
    RunSetup $probe
    $hashes['FIRST-RUN.md'] = $probeGuide
    CheckInstalled '0.1.1'
    RunSetup "$Bundle\$setup"
    $hashes['FIRST-RUN.md'] = $baseGuide
    CheckInstalled '0.1.0'
}
RunSetup "$dir\uninstall.exe"
for ($i=0; $i -lt 60; $i++) {
    $remaining = @($payload + 'uninstall.exe' | Where-Object { Test-Path -LiteralPath "$dir\$_" })
    if (!$remaining.Count -and !(Test-Path "HKCU:\$key")) { break }
    Start-Sleep -Milliseconds 500
}
if ($i -eq 60 -or (Get-FileHash $sample).Hash -ne $before) { throw 'Removal or preservation failed' }
'PASS installed payload, desktop confirmation, uninstall and external GIF preservation'
