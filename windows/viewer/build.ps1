#requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$viewerDir = $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $viewerDir)
$webDir = Join-Path $repoRoot 'web'
$background = Join-Path $viewerDir 'main_blue.png'
$logo = Join-Path $viewerDir 'logo_large.png'
$quitIcon = Join-Path $viewerDir 'quit.png'
$enterIcon = Join-Path $viewerDir 'enter.png'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path -LiteralPath $csc)) {
    throw "csc.exe not found: $csc"
}
if (-not (Test-Path -LiteralPath (Join-Path $webDir 'index.html'))) {
    throw "web viewer not found: $webDir"
}
if (-not (Test-Path -LiteralPath $background)) {
    throw "login background not found: $background"
}
if (-not (Test-Path -LiteralPath $logo)) {
    throw "login logo not found: $logo"
}
if (-not (Test-Path -LiteralPath $quitIcon)) {
    throw "quit icon not found: $quitIcon"
}
if (-not (Test-Path -LiteralPath $enterIcon)) {
    throw "enter icon not found: $enterIcon"
}

$dist = Join-Path $viewerDir 'dist'
$stage = Join-Path $dist 'TailRemoteViewer-win-x64'
if (Test-Path -LiteralPath $dist) {
    Remove-Item -LiteralPath $dist -Recurse -Force
}
New-Item -ItemType Directory -Path $stage -Force | Out-Null

$webZip = Join-Path $dist 'web.zip'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $webDir,
    $webZip,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false)

$exe = Join-Path $stage 'TailRemoteViewer.exe'
$cscArgs = @(
    '/nologo'
    '/codepage:65001'
    '/target:winexe'
    "/out:$exe"
    "/resource:$webZip,web.zip"
    "/resource:$background,main_blue.png"
    "/resource:$logo,logo_large.png"
    "/resource:$quitIcon,quit.png"
    "/resource:$enterIcon,enter.png"
    '/reference:System.dll'
    '/reference:System.Core.dll'
    '/reference:System.Windows.Forms.dll'
    '/reference:System.Drawing.dll'
    '/reference:System.IO.Compression.dll'
    '/reference:System.Management.dll'
    (Join-Path $viewerDir 'Program.cs')
)
& $csc @cscArgs
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $exe)) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}
Remove-Item -LiteralPath $webZip -Force

$version = 'unknown'
$git = Get-Command git -ErrorAction SilentlyContinue
if ($git) {
    $rev = & $git.Source -C $repoRoot rev-parse --short HEAD 2>$null
    if ($LASTEXITCODE -eq 0 -and $rev) {
        $version = ($rev | Select-Object -First 1).Trim()
    }
}

$template = Get-Content -LiteralPath (Join-Path $viewerDir 'package-readme.txt') -Raw -Encoding UTF8
$packageReadme = $template.Replace('@VERSION@', $version)
Set-Content -LiteralPath (Join-Path $stage 'README.txt') -Value $packageReadme -Encoding UTF8
Copy-Item -LiteralPath (Join-Path $repoRoot 'LICENSE') -Destination $stage
Copy-Item -LiteralPath (Join-Path $repoRoot 'THIRD_PARTY_LICENSES.md') -Destination $stage

$zip = Join-Path $dist 'TailRemoteViewer-win-x64.zip'
Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal

Write-Host "Built $exe"
Write-Host "Built $zip"
Write-Host "Version $version"
