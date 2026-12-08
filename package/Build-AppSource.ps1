# Builds the AppSource upload zip from the Package Deployer package.
# Run `dotnet publish` in this folder first; then: powershell -NoProfile -File Build-AppSource.ps1
# Output: bin\Vobiz_VobizCallingForDynamics365.zip (flat: package.zip, [Content_Types].xml, Input.xml, icon, licence HTML).
param([string]$Configuration = "Debug")
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$pdpkg = Get-ChildItem -LiteralPath (Join-Path $root "bin\$Configuration") -Filter "*.pdpkg.zip" | Select-Object -First 1
if (-not $pdpkg) { throw "No *.pdpkg.zip under bin\$Configuration - run 'dotnet publish' first." }
$stage = Join-Path $root "bin\appsource"
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage | Out-Null
Copy-Item -LiteralPath $pdpkg.FullName -Destination (Join-Path $stage "package.zip")
Get-ChildItem -LiteralPath (Join-Path $root "appsource") -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $stage }
$zip = Join-Path $root "bin\Vobiz_VobizCallingForDynamics365.zip"
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
# Flat zip (no base folder): AppSource rejects nested structures. .NET's ZipFile is used because
# Compress-Archive can fail on a file it has just copied ("being used by another process").
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Write-Host "AppSource zip: $zip"
Get-ChildItem -LiteralPath $stage -File | ForEach-Object { Write-Host ("  {0,8} {1}" -f $_.Length, $_.Name) }
