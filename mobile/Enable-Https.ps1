# Switch the YTCT preview to private HTTPS. No Funnel, DNS changes or router ports.
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
$node = tailscale status --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $node.BackendState -ne 'Running') { throw 'Connect Tailscale on this PC first.' }
$dns = $node.Self.DNSName.TrimEnd('.')
if ($dns -notmatch '^[a-z0-9.-]+\.ts\.net$') { throw 'Tailscale MagicDNS is required.' }
$target = 'http://127.0.0.1:47820'
$site = 'https://' + $dns
$serve = tailscale serve status --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Could not read Tailscale Serve settings.' }
function Test-YtctProxy([int]$Port) {
    $h = $serve.Web."$($dns):$Port".Handlers
    return ($null -ne $h -and @($h.PSObject.Properties).Count -eq 1 -and $h.'/'.Proxy -eq $target)
}
if ($serve.TCP.'443' -and (-not (Test-YtctProxy 443) -or -not $serve.TCP.'443'.HTTPS)) {
    throw 'Port 443 is already in use by a different Tailscale service. No settings were changed.'
}
if ($serve.AllowFunnel."$($dns):443") { throw 'Funnel is enabled for this address. YTCT requires a private endpoint.' }
$wasPreview = (Test-YtctProxy 47820) -and $serve.TCP.'47820'.HTTP
$pidText = (pm2.cmd pid ytct-mobile | Out-String).Trim()
if ($pidText -notmatch '^[1-9][0-9]*$') { throw 'Start the ytct-mobile PM2 helper before enabling HTTPS.' }
if ((Invoke-WebRequest -UseBasicParsing -Uri "$target/app.webmanifest" -TimeoutSec 5).StatusCode -ne 200) {
    throw 'The local helper is unavailable.'
}
Write-Host "Private YTCT address: $site"
Write-Host 'This enables HTTPS for the phone share target and notifications.'
Write-Host "The certificate records $dns in public certificate transparency logs."
Write-Host 'Access stays restricted to your Tailscale network. This does not enable Funnel.'
if ($CheckOnly) { Write-Host 'Check passed. Nothing changed.'; return }
if ((Read-Host 'Type YES to continue') -cne 'YES') { Write-Host 'No changes made.'; return }
Write-Host 'If Tailscale shows an approval link, open it and confirm HTTPS certificates, then return here.'
tailscale serve --bg --https=443 $target
if ($LASTEXITCODE -ne 0) { throw 'Tailscale did not enable HTTPS. The preview was left in place.' }
$env:YTCT_ORIGIN = $site
pm2.cmd restart ytct-mobile --update-env
if ($LASTEXITCODE -ne 0) { throw 'PM2 could not restart the helper.' }
$verified = $false
for ($i = 0; $i -lt 15; $i++) {
    try {
        $result = Invoke-WebRequest -UseBasicParsing -Uri "$site/app.webmanifest" -TimeoutSec 6
        $body = $result.Content
        if ($body -is [byte[]]) { $body = [Text.Encoding]::UTF8.GetString($body) }
        if ($result.StatusCode -eq 200 -and ($body | ConvertFrom-Json).short_name -eq 'YTCT') {
            $verified = $true
            break
        }
    } catch { Start-Sleep -Seconds 2 }
}
if (-not $verified) {
    if ($wasPreview) {
        $env:YTCT_ORIGIN = "http://$($dns):47820"
        pm2.cmd restart ytct-mobile --update-env
    }
    throw 'Could not verify the private certificate. Check Tailscale and run this launcher again.'
}
if ($wasPreview) {
    tailscale serve --http=47820 off
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Disable the old YTCT HTTP preview on port 47820 in Tailscale Serve.' }
}
pm2.cmd save
if ($LASTEXITCODE -ne 0) { throw 'PM2 could not save its process list.' }
Write-Host "Verified $site"
Write-Host 'Visit http://127.0.0.1:47821/ on this PC and scan the new QR in Chrome on Android.'
Write-Host 'Choose Add to Home screen, then Install. Share a video from YouTube to YTCT.'
