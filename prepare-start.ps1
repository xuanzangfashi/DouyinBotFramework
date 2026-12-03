$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-NpmCli($NodePath) {
    if (!$NodePath) { return }
    $cli = Join-Path (Split-Path -Parent $NodePath) 'node_modules\npm\bin\npm-cli.js'
    if (Test-Path -LiteralPath $cli -PathType Leaf) { return $cli }
}

function Test-Dependencies($NodePath) {
    if (!$NodePath) { return $false }
    & $NodePath --input-type=module -e "import('playwright-core').catch(() => process.exitCode = 1)"
    return $LASTEXITCODE -eq 0
}

function Test-Node($NodePath) {
    if (!(Test-Path -LiteralPath $NodePath -PathType Leaf)) { return $false }
    & $NodePath -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
    return $LASTEXITCODE -eq 0
}

function Install-PortableNode($Runtime, $Portable) {
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (!$arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    $arch = switch ($arch) {
        'AMD64' { 'x64' }
        'ARM64' { 'arm64' }
        'x86' { 'x86' }
        default { throw "Unsupported Windows processor architecture: $arch" }
    }

    Write-Host "Downloading portable Node.js 22 for Windows ($arch)..."
    $distribution = 'https://nodejs.org/dist'
    $manifest = (Invoke-WebRequest -UseBasicParsing -Uri "$distribution/latest-v22.x/SHASUMS256.txt" -TimeoutSec 30).Content
    $pattern = "(?m)^(?<hash>[a-f0-9]{64})[ \t]+(?<name>node-(?<version>v22\.\d+\.\d+)-win-$arch\.zip)[ \t]*\r?$"
    $release = [regex]::Match($manifest, $pattern)
    if (!$release.Success) { throw 'The official Node.js checksum list has no matching Windows archive.' }

    $stage = Join-Path $Runtime ('download-' + [guid]::NewGuid().ToString('N'))
    New-Item -Path $stage -ItemType Directory | Out-Null
    try {
        $name = $release.Groups['name'].Value
        $version = $release.Groups['version'].Value
        $archive = Join-Path $stage $name
        Invoke-WebRequest -UseBasicParsing -Uri "$distribution/$version/$name" -TimeoutSec 120 -OutFile $archive
        $sha256 = [Security.Cryptography.SHA256]::Create()
        $stream = [IO.File]::OpenRead($archive)
        try {
            $hash = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')
        } finally {
            $stream.Dispose()
            $sha256.Dispose()
        }
        if ($hash -ne $release.Groups['hash'].Value) {
            throw 'The portable Node.js download failed its SHA-256 checksum.'
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
        $unpacked = Join-Path $stage ([IO.Path]::GetFileNameWithoutExtension($name))
        if (!(Get-NpmCli (Join-Path $unpacked 'node.exe'))) { throw 'The Node.js archive has no npm executable.' }

        if (Test-Path -LiteralPath $Portable -PathType Container) {
            # Preserve an incomplete runtime when replacing it after a failed setup.
            $resolvedPortable = (Resolve-Path -LiteralPath $Portable).ProviderPath
            if ((Split-Path -Parent $resolvedPortable) -ne $Runtime) { throw 'The portable runtime is outside .runtime.' }
            $backup = Join-Path $Runtime ('node-incomplete-' + [guid]::NewGuid().ToString('N'))
            [IO.Directory]::Move($resolvedPortable, $backup)
        }
        [IO.Directory]::Move($unpacked, $Portable)
    } finally {
        $resolvedStage = (Resolve-Path -LiteralPath $stage).ProviderPath
        if ((Split-Path -Parent $resolvedStage) -eq $Runtime) {
            Remove-Item -LiteralPath $resolvedStage -Recurse -Force
        }
    }
}

Set-Location -LiteralPath $PSScriptRoot
$lock = $null
try {
    $runtime = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '.runtime'))
    [IO.Directory]::CreateDirectory($runtime) | Out-Null
    $runtime = (Resolve-Path -LiteralPath $runtime).ProviderPath
    $lockPath = Join-Path $runtime 'setup.lock'
    $deadline = [DateTime]::UtcNow.AddMinutes(4)
    while (!$lock) {
        try {
            $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
        } catch [IO.IOException] {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'Timed out waiting for another launcher to finish setup.' }
            Start-Sleep -Milliseconds 300
        }
    }

    $node = $env:DOUYIN_NODE
    if (Test-Dependencies $node) { exit 0 }
    $npmCli = Get-NpmCli $node
    if (!$npmCli) {
        $portable = Join-Path $runtime 'node'
        $node = Join-Path $portable 'node.exe'
        $npmCli = Get-NpmCli $node
        if (!$npmCli -or !(Test-Node $node)) {
            Install-PortableNode $runtime $portable
            $npmCli = Get-NpmCli $node
        }
    }

    if (!(Test-Dependencies $node)) {
        Write-Host 'Installing project dependencies with npm...'
        & $node $npmCli install --prefix $PSScriptRoot --no-package-lock --ignore-scripts --no-audit --no-fund
        if (($LASTEXITCODE -ne 0) -or !(Test-Dependencies $node)) {
            throw 'Unable to load the installed dependencies. Check the npm output and run the launcher again.'
        }
    }
} catch {
    [Console]::Error.WriteLine("Startup setup failed: $($_.Exception.Message)")
    exit 1
} finally {
    if ($lock) { $lock.Dispose() }
}
