$ErrorActionPreference = 'Stop'
$url = 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe'
$directory = Join-Path ([IO.Path]::GetTempPath()) ('SharedDesktopDriver-' + [Guid]::NewGuid().ToString('N'))
try {
    $architecture = $env:PROCESSOR_ARCHITEW6432
    if (-not $architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
    if ($architecture -ne 'AMD64') { throw 'Windows x64 is required.' }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    New-Item -ItemType Directory -Path $directory | Out-Null
    $installer = Join-Path $directory 'ViGEmBus_1.22.0.exe'
    Write-Host 'Downloading optional ViGEmBus 1.22.0 (about 6 MB) from the official GitHub release...'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $installer -TimeoutSec 300
    if ((Get-Item -LiteralPath $installer).Length -ne 6278576) { throw 'Unexpected installer size. Download was not accepted.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=Nefarius Software Solutions e\.U\.') {
        throw 'The installer must have a valid Authenticode signature from Nefarius Software Solutions e.U.'
    }
    Write-Host ('Verified publisher: ' + $signature.SignerCertificate.Subject)
    Write-Host 'Follow the driver installation window and confirm the Windows administrator prompt.'
    $result = Start-Process -FilePath $installer -Verb RunAs -Wait -PassThru
    if ($result.ExitCode -eq 3010) {
        Write-Host 'Driver installed. Restart Windows before enabling gamepad forwarding.' -ForegroundColor Green
    } elseif ($result.ExitCode -eq 0) {
        Write-Host 'Driver installer finished. Return to the HTTPS workspace and enable gamepad forwarding.' -ForegroundColor Green
    } else { throw ('Driver installer exited with code ' + $result.ExitCode) }
    Write-Host 'The optional driver is shared by other applications. Agent uninstall does not remove it.'
} catch {
    Write-Host ('ERROR: ' + $_.Exception.Message) -ForegroundColor Red
    exit 1
} finally { if (Test-Path -LiteralPath $directory) { Remove-Item -LiteralPath $directory -Recurse -Force } }
