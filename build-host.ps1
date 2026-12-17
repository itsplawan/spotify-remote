# build-host.ps1 - builds PlaylistMini (the WebView2 desktop host) and optionally
# uploads the distributable zip back to Cloudflare KV so /download serves it.
#
# Usage:
#   .\build-host.ps1            # build + zip only
#   .\build-host.ps1 -Upload    # build + zip + upload to KV
#
# Notes:
#   - Prerequisite: .NET SDK 11.0 (https://dotnet.microsoft.com/download/dotnet/11.0).
#   - We publish framework-dependent (NOT self-contained): KV values are capped at
#     25 MB, and a self-contained runtime is far bigger. The built app therefore
#     needs the .NET 11 Windows Desktop Runtime on any machine that runs it
#     (this machine has it via the SDK).
#   - To test locally, run PlaylistMini\publish\PlaylistMini.exe, or copy the
#     publish output over %LOCALAPPDATA%\PlaylistMini.

param(
  [switch]$Upload,
  [string]$Output = "publish"
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$proj = Join-Path $root "PlaylistMini\PlaylistMini.csproj"
$out  = Join-Path $root "PlaylistMini\$Output"
$zip  = Join-Path $root "PlaylistMini-Windows.zip"

Write-Host "==> dotnet publish (Release, framework-dependent)"
& dotnet publish "$proj" -c Release -o $out
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed" }

Write-Host "==> Zipping publish output"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $out "*") -DestinationPath $zip -CompressionLevel Optimal

$size = [math]::Round((Get-Item $zip).Length / 1MB, 2)
if ($size -gt 25) { Write-Warning "Zip is ${size}MB - over the 25MB KV limit!" }
Write-Host "==> Zip ready: $zip ($size MB)"

if ($Upload) {
  Write-Host "==> Uploading to KV: dl:PlaylistMini-Windows.zip"
  $w = Join-Path $root "node_modules\.bin\wrangler.cmd"
  if (-not (Test-Path $w)) { throw "wrangler not found - run 'npm install' in the repo first" }
  & $w kv key put --remote --binding=KV "dl:PlaylistMini-Windows.zip" --path $zip
  if ($LASTEXITCODE -ne 0) { throw "KV upload failed" }
  Write-Host "==> Uploaded. Fresh /download will serve the new host."
} else {
  Write-Host "==> Not uploaded. Re-run with -Upload when you want to ship it."
}
