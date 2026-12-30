# Windows x64: official LGPL shared library, deliberately outside source control.
param([string]$Archive)
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '../target/mpv'
New-Item -ItemType Directory -Force $root | Out-Null
$url = 'https://github.com/mpv-player/mpv/releases/download/v0.42.0/libmpv-v0.42.0-x86_64-w64-mingw32-lgpl.zip'
if (!$Archive) {
    $Archive = Join-Path $root 'libmpv-0.42.0.zip'
    if (!(Test-Path $Archive)) {
        curl.exe --fail --location --retry 2 --output "$Archive.part" $url
        if ($LASTEXITCODE -ne 0) { throw 'libmpv download failed' }
        Move-Item "$Archive.part" $Archive -Force
    }
}
if ((Get-FileHash $Archive -Algorithm SHA256).Hash -ne '8e5f77430efc53ef175804ba6618527e3af0448a0dcabf04d3cc72659d1a6fce') { throw 'libmpv archive checksum mismatch' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $Archive).Path)
try {
    foreach ($file in 'libmpv-2.dll','LICENSE.LGPL') {
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($file), (Join-Path $root $file), $true)
    }
} finally { $zip.Dispose() }
Write-Host 'libmpv 0.42.0 (LGPL x64) ready'
