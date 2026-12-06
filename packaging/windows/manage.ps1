param([Parameter(Mandatory = $true)][ValidateSet('Install', 'Uninstall', 'Check')][string]$Action)
$ErrorActionPreference = 'Stop'

try {
    $info = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'build-info.json') -Raw | ConvertFrom-Json
    if ($info.serviceName -cne 'SharedDesktopAgent') { throw 'Unexpected service identity in build-info.json.' }
    $agent = Join-Path $PSScriptRoot 'SharedDesktopAgent.exe'
    $architecture = $env:PROCESSOR_ARCHITEW6432
    if (-not $architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
    if ($architecture -ne 'AMD64') { throw 'This package requires Windows x64 (AMD64 / Intel 64).' }

    if ($Action -eq 'Check') {
        Write-Host ('Windows: ' + [Environment]::OSVersion.VersionString)
        Write-Host ('Architecture: ' + $architecture)
        Write-Host ('Agent endpoint: ' + $info.agentUrl)
        Write-Host ('Browser: ' + $info.webUrl)
        $service = Get-Service -Name $info.serviceName -ErrorAction SilentlyContinue
        if ($service) {
            Write-Host ('Service: ' + $service.Name + ' / ' + $service.Status)
            $details = Get-CimInstance Win32_Service -Filter ("Name='" + $info.serviceName + "'")
            Write-Host ('Service account: ' + $details.StartName)
        } else { Write-Host 'Service: not installed. Ask the operator which deployment mode is approved.' }
        $failed = $false
        foreach ($address in @($info.agentUrl, $info.webUrl)) {
            $uri = [Uri]$address
            $port = $uri.Port
            if ($port -lt 1) { if ($uri.Scheme -eq 'wss') { $port = 443 } else { $port = 80 } }
            $client = New-Object System.Net.Sockets.TcpClient
            try {
                $pending = $client.BeginConnect($uri.DnsSafeHost, $port, $null, $null)
                try {
                    if (-not $pending.AsyncWaitHandle.WaitOne(3000)) { throw 'timeout' }
                    $client.EndConnect($pending)
                } finally { $pending.AsyncWaitHandle.Close() }
                Write-Host ('PASS TCP ' + $uri.DnsSafeHost + ':' + $port) -ForegroundColor Green
            } catch {
                $failed = $true
                Write-Host ('FAIL TCP ' + $uri.DnsSafeHost + ':' + $port + ' - ' + $_.Exception.Message) -ForegroundColor Red
            } finally { $client.Close() }
        }
        Write-Host 'TCP reachability does not confirm enrollment. Refresh the device list in the browser.'
        if ($failed) { exit 1 }
        exit 0
    }

    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'This service action needs a terminal explicitly opened as administrator. No automatic elevation was performed.'
    }

    if ((Get-FileHash -LiteralPath $agent -Algorithm SHA256).Hash -ne $info.executableSha256) {
        throw 'The agent checksum does not match build-info.json. Extract a fresh copy of the package.'
    }
    $existing = Get-Service -Name $info.serviceName -ErrorAction SilentlyContinue
    if ($Action -eq 'Install') {
        if ($existing) { throw ('Service ' + $info.serviceName + ' already exists. Uninstall this test agent before reinstalling.') }
        Write-Host ('Agent endpoint: ' + $info.agentUrl)
        Write-Host 'This installs a persistent remote-management service that starts with Windows. Use only on an authorized machine.'
        if ((Read-Host 'Type INSTALL to confirm the service installation') -cne 'INSTALL') {
            throw 'Service installation cancelled.'
        }
        if ($info.nativeVideo) {
            if ($info.nativeVideo.filename -cne 'SharedDesktopCapture.exe' -or $info.nativeVideo.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid native capture manifest.' }
            if ($info.nativeVideo.installedFilename -cne ('capture-' + $info.nativeVideo.sha256.Substring(0, 16) + '.exe')) { throw 'Native capture destination does not match the checksum.' }
            $capture = Join-Path $PSScriptRoot 'SharedDesktopCapture.exe'
            if ((Get-FileHash -LiteralPath $capture -Algorithm SHA256).Hash -ne $info.nativeVideo.sha256) { throw 'Native capture checksum mismatch.' }
            $captureDirectory = Join-Path $env:ProgramFiles 'SharedDesktopAgent\native-video'
            New-Item -ItemType Directory -Force -Path $captureDirectory | Out-Null
            & "$env:SystemRoot\System32\icacls.exe" $captureDirectory '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Cannot protect native capture directory.' }
            Copy-Item -LiteralPath $capture -Destination (Join-Path $captureDirectory $info.nativeVideo.installedFilename) -Force
        }
        Write-Host 'Installing the shared desktop agent as a Windows service...'
        $result = Start-Process -FilePath $agent -ArgumentList '-fullinstall' -WorkingDirectory $PSScriptRoot -Wait -PassThru
        if ($result.ExitCode -ne 0) { throw ('Agent installer exited with code ' + $result.ExitCode) }
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            $service = Get-Service -Name $info.serviceName -ErrorAction SilentlyContinue
            if ($service -and $service.Status -eq 'Running') { break }
            Start-Sleep -Milliseconds 500
        }
        if (-not $service -or $service.Status -ne 'Running') {
            throw ('Installation did not produce a running ' + $info.serviceName + ' service. Check Windows Services and run check-connection.cmd.')
        }
        Write-Host ('Installed: ' + $service.Name + ' / ' + $service.Status) -ForegroundColor Green
        Write-Host ('Open ' + $info.webUrl + ', sign in and refresh devices. Then select this Windows computer.')
        Write-Host 'The service starts automatically with Windows. Use uninstall.cmd to remove this test agent.'
    } else {
        if (-not $existing) { Write-Host 'This test agent is not installed.'; exit 0 }
        Write-Host 'Removing the shared desktop agent service...'
        $result = Start-Process -FilePath $agent -ArgumentList '-fulluninstall' -WorkingDirectory $PSScriptRoot -Wait -PassThru
        if ($result.ExitCode -ne 0) { throw ('Agent uninstaller exited with code ' + $result.ExitCode) }
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            if (-not (Get-Service -Name $info.serviceName -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 500
        }
        if (Get-Service -Name $info.serviceName -ErrorAction SilentlyContinue) { throw 'The agent service is still present. Check Windows Services.' }
        Write-Host 'Test agent removed.' -ForegroundColor Green
    }
} catch {
    Write-Host ('ERROR: ' + $_.Exception.Message) -ForegroundColor Red
    exit 1
}
