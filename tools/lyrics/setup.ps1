<#
  Jusic lyrics engine installer (Windows PowerShell 5.1 or later, no admin).

  Run by the server, hidden:
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\lyrics\setup.ps1

  Installs into %LOCALAPPDATA%\jusic\lyrics (or $env:JUSIC_LYRICS_HOME):
    uv\        uv.exe, its download cache and its managed Python
    venv\      Python 3.12 with PyTorch (CUDA when there is an NVIDIA GPU),
               audio-separator, stable-ts, imageio-ffmpeg
    venv\ffmpeg\ffmpeg.exe   (the worker puts this folder on PATH)
    models\    empty; models download there on first use, never here
    setup.log  everything this script and the tools it ran printed

  Progress: one JSON object per line on stdout,
    {"event":"setup","step":"torch","message":"Installing PyTorch ..."}
  On failure: exit code 1, a last {"event":"setup","step":"error",...} line,
  and "SetupError: <why>" on stderr. Running it again is safe; finished steps
  are skipped.
#>

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is very slow with a progress bar

$Utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $Utf8 } catch { }
$OutputEncoding = $Utf8
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

$TorchVersion = '2.11.*'
$TorchaudioVersion = '2.11.*'
$PythonVersion = '3.12'
$UvUrl = 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip'
$TorchIndexes = @(
    @{ Name = 'cu128'; Url = 'https://download.pytorch.org/whl/cu128' },
    @{ Name = 'cu126'; Url = 'https://download.pytorch.org/whl/cu126' }
)

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Worker = Join-Path $ScriptDir 'worker.py'
$Requirements = Join-Path $ScriptDir 'requirements.txt'

if ($env:JUSIC_LYRICS_HOME) {
    $HomeDir = $env:JUSIC_LYRICS_HOME
} else {
    $base = $env:LOCALAPPDATA
    if (-not $base) { $base = [Environment]::GetFolderPath('LocalApplicationData') }
    $HomeDir = Join-Path $base 'jusic\lyrics'
}
$HomeDir = [IO.Path]::GetFullPath($HomeDir)
$UvDir = Join-Path $HomeDir 'uv'
$UvExe = Join-Path $UvDir 'uv.exe'
$VenvDir = Join-Path $HomeDir 'venv'
$Python = Join-Path $VenvDir 'Scripts\python.exe'
$ModelsDir = Join-Path $HomeDir 'models'
$FfmpegDir = Join-Path $VenvDir 'ffmpeg'
$LogPath = Join-Path $HomeDir 'setup.log'

$script:Log = $null
$script:ToolLines = New-Object System.Collections.Generic.List[string]
$script:Step = 'prepare'

# ---------------------------------------------------------------- output ---

function Write-Log([string]$Text) {
    if ($script:Log) {
        try { $script:Log.WriteLine(('{0:HH:mm:ss} {1}' -f (Get-Date), $Text)) } catch { }
    }
}

function Send-Progress([string]$Step, [string]$Message) {
    $script:Step = $Step
    $obj = New-Object PSObject -Property ([ordered]@{ event = 'setup'; step = $Step; message = $Message })
    $json = $obj | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
    Write-Log "[$Step] $Message"
}

function Stop-Setup([string]$Message) {
    throw (New-Object System.Exception($Message))
}

# ----------------------------------------------------------- native tools ---

# Runs a program, logs everything it prints, keeps its last lines for error
# messages, and returns its exit code. Windows PowerShell turns a native
# program's stderr lines into error records, which 'Stop' would make fatal,
# so this runs with 'Continue' and judges by the exit code alone.
function Invoke-Tool {
    param([string]$Exe, [string[]]$Arguments = @())
    $script:ToolLines = New-Object System.Collections.Generic.List[string]
    Write-Log ('> "' + $Exe + '" ' + ($Arguments -join ' '))
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $code = 1
    try {
        & $Exe @Arguments 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { $line = $_.Exception.Message } else { $line = [string]$_ }
            if ($line) {
                Write-Log ('  ' + $line)
                $script:ToolLines.Add($line)
            }
        }
        $code = $LASTEXITCODE
    } catch {
        Write-Log ('  could not run: ' + $_.Exception.Message)
        $script:ToolLines.Add($_.Exception.Message)
        $code = 1
    } finally {
        $ErrorActionPreference = $old
    }
    if ($null -eq $code) { $code = 0 }
    return [int]$code
}

# The most telling line of the last tool's output, for an error message.
function Get-ToolReason {
    $lines = @($script:ToolLines | Where-Object { $_ -and $_.Trim() })
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        if ($lines[$i] -match '(?i)error|failed|cannot|could not|not found|no solution|unsatisfiable|denied') {
            return $lines[$i].Trim()
        }
    }
    if ($lines.Count) { return $lines[$lines.Count - 1].Trim() }
    return 'no output'
}

function Get-ToolOutput {
    return @($script:ToolLines | Where-Object { $_ -and $_.Trim() } | ForEach-Object { $_.Trim() })
}

function Invoke-Uv([string[]]$Arguments) {
    return (Invoke-Tool -Exe $UvExe -Arguments $Arguments)
}

# ------------------------------------------------------------------ steps ---

function Save-Download([string]$Url, [string]$OutFile) {
    $last = $null
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            if (Test-Path -LiteralPath $OutFile) { Remove-Item -LiteralPath $OutFile -Force }
            Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -TimeoutSec 300
            if ((Get-Item -LiteralPath $OutFile).Length -gt 0) { return }
        } catch {
            $last = $_.Exception.Message
            Write-Log "download attempt $attempt failed: $last"
            Start-Sleep -Seconds (3 * $attempt)
        }
    }
    Stop-Setup "Could not download $Url ($last). Check the internet connection and try again."
}

function Install-Uv {
    if (Test-Path -LiteralPath $UvExe) {
        if ((Invoke-Uv @('--version')) -eq 0) {
            Send-Progress 'uv' ('Using ' + ((Get-ToolOutput) -join ' '))
            return
        }
        Write-Log 'the existing uv.exe does not run; downloading it again'
    }
    Send-Progress 'uv' 'Downloading the uv package manager...'
    $zip = Join-Path $UvDir 'uv-download.zip'
    $unpack = Join-Path $UvDir 'unpack'
    Save-Download $UvUrl $zip
    if (Test-Path -LiteralPath $unpack) { Remove-Item -LiteralPath $unpack -Recurse -Force }
    Expand-Archive -LiteralPath $zip -DestinationPath $unpack -Force
    $found = Get-ChildItem -LiteralPath $unpack -Recurse -Filter 'uv.exe' | Select-Object -First 1
    if (-not $found) { Stop-Setup 'The uv download did not contain uv.exe' }
    Get-ChildItem -LiteralPath $found.DirectoryName -Filter '*.exe' | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $UvDir $_.Name) -Force
    }
    Remove-Item -LiteralPath $unpack -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    if ((Invoke-Uv @('--version')) -ne 0) { Stop-Setup ('uv does not run: ' + (Get-ToolReason)) }
    Send-Progress 'uv' ('Installed ' + ((Get-ToolOutput) -join ' '))
}

function Get-VenvPythonVersion {
    if (-not (Test-Path -LiteralPath $Python)) { return $null }
    if ((Invoke-Tool -Exe $Python -Arguments @('-c', "import sys;print('%d.%d' % sys.version_info[:2])")) -ne 0) { return $null }
    $out = @(Get-ToolOutput)
    if ($out.Count) { return $out[$out.Count - 1] }
    return $null
}

function Install-Python {
    $have = Get-VenvPythonVersion
    if ($have -eq $PythonVersion) {
        Send-Progress 'python' "Using Python $have"
        return
    }
    if (Test-Path -LiteralPath $VenvDir) {
        Write-Log "the venv has Python '$have'; making a new one"
        Remove-Item -LiteralPath $VenvDir -Recurse -Force
    }
    Send-Progress 'python' "Installing Python $PythonVersion..."
    $code = Invoke-Uv @('venv', '--python', $PythonVersion, '--python-preference', 'only-managed', '--no-project', $VenvDir)
    if ($code -ne 0) { Stop-Setup ("Could not create the Python environment: " + (Get-ToolReason)) }
    $have = Get-VenvPythonVersion
    if ($have -ne $PythonVersion) { Stop-Setup "The new Python environment does not run (got '$have')" }
    Send-Progress 'python' "Python $have is ready"
}

function Find-NvidiaGpu {
    $names = @()
    try {
        $names = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction Stop |
            Where-Object { $_.Name -match 'NVIDIA' } | ForEach-Object { $_.Name })
    } catch {
        Write-Log ('could not list video controllers: ' + $_.Exception.Message)
    }
    if (-not $names.Count) {
        $smi = Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'
        if (-not (Test-Path -LiteralPath $smi)) {
            $cmd = Get-Command 'nvidia-smi.exe' -ErrorAction SilentlyContinue
            if ($cmd) { $smi = $cmd.Source } else { $smi = $null }
        }
        if ($smi -and ((Invoke-Tool -Exe $smi -Arguments @('--query-gpu=name', '--format=csv,noheader')) -eq 0)) {
            $names = @(Get-ToolOutput)
        }
    }
    if ($names.Count) { return $names[0] }
    return $null
}

# Prints "version|cuda build|cuda usable", e.g. "2.11.0+cu128|12.8|True".
function Get-TorchInfo {
    $code = Invoke-Tool -Exe $Python -Arguments @('-c',
        "import torch;print('%s|%s|%s' % (torch.__version__, torch.version.cuda, torch.cuda.is_available()))")
    if ($code -ne 0) { return $null }
    $line = @(Get-ToolOutput | Where-Object { $_ -match '^\d+\.\d+.*\|.*\|' }) | Select-Object -Last 1
    if (-not $line) { return $null }
    $parts = $line.Split('|')
    return @{ Version = $parts[0]; Cuda = $(if ($parts[1] -eq 'None') { $null } else { $parts[1] }); Usable = ($parts[2] -eq 'True') }
}

function Test-TorchWanted($Info, [bool]$WantCuda) {
    if (-not $Info) { return $false }
    if (-not ($Info.Version -like '2.11.*')) { return $false }
    if ($WantCuda -and -not $Info.Cuda) { return $false }
    return $true
}

# Returns the uv arguments that select the PyTorch build that worked, so the
# later install keeps resolving torch from the same place.
function Install-Torch([string]$Gpu) {
    $wantCuda = [bool]$Gpu
    $info = Get-TorchInfo
    if (Test-TorchWanted $info $wantCuda) {
        Send-Progress 'torch' ('Using PyTorch ' + $info.Version)
        if ($info.Cuda) { return @('--torch-backend=cu' + ($info.Cuda -replace '\.', '')) }
        return @('--torch-backend=cpu')
    }
    $pkgs = @("torch==$TorchVersion", "torchaudio==$TorchaudioVersion")
    $base = @('pip', 'install', '--python', $Python, '--reinstall-package', 'torch', '--reinstall-package', 'torchaudio')
    if (-not $wantCuda) {
        Send-Progress 'torch' 'No NVIDIA graphics card found: installing PyTorch for the CPU (songs will time slowly)...'
        $code = Invoke-Uv ($base + @('--torch-backend=cpu') + $pkgs)
        if ($code -ne 0) { Stop-Setup ('Could not install PyTorch: ' + (Get-ToolReason)) }
        $info = Get-TorchInfo
        if (-not $info) { Stop-Setup ('PyTorch was installed but does not load: ' + (Get-ToolReason)) }
        Send-Progress 'torch' ('PyTorch ' + $info.Version + ' (CPU) is ready')
        return @('--torch-backend=cpu')
    }

    Send-Progress 'torch' "Installing PyTorch with CUDA for $Gpu (about 3 GB)..."
    $attempts = @(@{ Label = 'auto'; Args = @('--torch-backend=auto') })
    foreach ($ix in $TorchIndexes) {
        $attempts += ,@{ Label = $ix.Name; Args = @('--index-url', $ix.Url) }
    }
    $reasons = @()
    foreach ($attempt in $attempts) {
        Write-Log ('trying the PyTorch build: ' + $attempt.Label)
        $code = Invoke-Uv ($base + $attempt.Args + $pkgs)
        if ($code -ne 0) {
            $reasons += ($attempt.Label + ': ' + (Get-ToolReason))
            continue
        }
        $info = Get-TorchInfo
        if (Test-TorchWanted $info $true) {
            $backend = 'cu' + ($info.Cuda -replace '\.', '')
            if ($info.Usable) {
                Send-Progress 'torch' ('PyTorch ' + $info.Version + ' with CUDA ' + $info.Cuda + ' is ready')
            } else {
                Send-Progress 'torch' ('PyTorch ' + $info.Version + ' is installed, but it cannot use the GPU yet. ' +
                    'Updating the NVIDIA driver usually fixes this; until then songs time on the CPU.')
            }
            return @('--torch-backend=' + $backend)
        }
        if ($info) { $reasons += ($attempt.Label + ': got ' + $info.Version + ' without CUDA') }
        else { $reasons += ($attempt.Label + ': PyTorch does not load: ' + (Get-ToolReason)) }
    }
    Stop-Setup ('Could not install PyTorch with CUDA support (' + ($reasons -join '; ') +
        '). Updating the NVIDIA driver and trying again may help.')
}

function Install-Packages([string[]]$TorchArgs) {
    Send-Progress 'packages' 'Installing audio-separator, stable-ts and Whisper...'
    $code = Invoke-Uv (@('pip', 'install', '--python', $Python) + $TorchArgs + @('-r', $Requirements))
    if ($code -ne 0) { Stop-Setup ('Could not install the Python packages: ' + (Get-ToolReason)) }
    Send-Progress 'packages' 'Python packages are ready'
}

function Repair-Torch([string]$Gpu, [string[]]$TorchArgs) {
    if (-not $Gpu) { return }
    $info = Get-TorchInfo
    if (Test-TorchWanted $info $true) { return }
    # Something in the second install swapped in a CPU-only build: put the CUDA one back.
    Send-Progress 'torch' 'Putting the CUDA build of PyTorch back...'
    $code = Invoke-Uv (@('pip', 'install', '--python', $Python, '--reinstall-package', 'torch',
        '--reinstall-package', 'torchaudio', '--no-deps') + $TorchArgs + @("torch==$TorchVersion", "torchaudio==$TorchaudioVersion"))
    $info = Get-TorchInfo
    if ($code -ne 0 -or -not (Test-TorchWanted $info $true)) {
        Stop-Setup ('PyTorch lost its CUDA support while installing the other packages: ' + (Get-ToolReason))
    }
}

function Install-Ffmpeg {
    Send-Progress 'ffmpeg' 'Setting up ffmpeg...'
    $saved = $env:IMAGEIO_FFMPEG_EXE
    Remove-Item Env:\IMAGEIO_FFMPEG_EXE -ErrorAction SilentlyContinue
    try {
        $code = Invoke-Tool -Exe $Python -Arguments @('-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())')
    } finally {
        if ($saved) { $env:IMAGEIO_FFMPEG_EXE = $saved }
    }
    $source = @(Get-ToolOutput) | Select-Object -Last 1
    if ($code -ne 0 -or -not $source -or -not (Test-Path -LiteralPath $source)) {
        Stop-Setup ('Could not find the ffmpeg that comes with imageio-ffmpeg: ' + (Get-ToolReason))
    }
    New-Item -ItemType Directory -Force -Path $FfmpegDir | Out-Null
    $target = Join-Path $FfmpegDir 'ffmpeg.exe'
    $copy = $true
    if (Test-Path -LiteralPath $target) {
        $copy = ((Get-Item -LiteralPath $target).Length -ne (Get-Item -LiteralPath $source).Length)
    }
    if ($copy) { Copy-Item -LiteralPath $source -Destination $target -Force }
    if ((Invoke-Tool -Exe $target -Arguments @('-hide_banner', '-version')) -ne 0) {
        Stop-Setup ('ffmpeg does not run: ' + (Get-ToolReason))
    }
    Send-Progress 'ffmpeg' ('ffmpeg is ready (' + ((Get-ToolOutput | Select-Object -First 1) -replace '^ffmpeg version (\S+).*$', '$1') + ')')
}

function Test-Engine {
    Send-Progress 'check' 'Checking the engine...'
    $code = Invoke-Tool -Exe $Python -Arguments @($Worker, 'check', '--deep', '--models', $ModelsDir)
    $line = @(Get-ToolOutput | Where-Object { $_.StartsWith('{') }) | Select-Object -Last 1
    $result = $null
    if ($line) { try { $result = $line | ConvertFrom-Json } catch { $result = $null } }
    if (-not $result) { Stop-Setup ('The engine check did not answer: ' + (Get-ToolReason)) }
    if ($code -ne 0 -or -not $result.ok) {
        $why = $result.error
        if (-not $why) { $why = Get-ToolReason }
        Stop-Setup ('The engine check failed: ' + $why)
    }
    if ($result.cuda) {
        $what = 'on ' + $result.gpu
        if ($result.vramGb) { $what += ' (' + $result.vramGb + ' GB)' }
    } else {
        $what = 'on the CPU'
    }
    Send-Progress 'check' ('The engine works ' + $what + '. Models download the first time songs are timed.')
}

# ------------------------------------------------------------------- main ---

$exitCode = 0
try {
    New-Item -ItemType Directory -Force -Path $HomeDir, $UvDir, $ModelsDir | Out-Null
    $script:Log = New-Object System.IO.StreamWriter($LogPath, $false, $Utf8)
    $script:Log.AutoFlush = $true
    Write-Log ('setup started; home ' + $HomeDir + '; PowerShell ' + $PSVersionTable.PSVersion + '; ' +
        [Environment]::OSVersion.VersionString + '; 64-bit OS: ' + [Environment]::Is64BitOperatingSystem)
    Send-Progress 'prepare' ('Installing the lyrics engine in ' + $HomeDir)

    if (-not [Environment]::Is64BitOperatingSystem) { Stop-Setup 'The lyrics engine needs 64-bit Windows' }
    if (-not (Test-Path -LiteralPath $Worker)) { Stop-Setup "worker.py is missing next to setup.ps1 ($Worker)" }
    if (-not (Test-Path -LiteralPath $Requirements)) { Stop-Setup "requirements.txt is missing next to setup.ps1" }

    # Everything uv downloads or installs stays under the engine's home.
    $env:UV_CACHE_DIR = Join-Path $UvDir 'cache'
    $env:UV_PYTHON_INSTALL_DIR = Join-Path $UvDir 'python'
    $env:UV_NO_PROGRESS = '1'
    $env:UV_PYTHON_DOWNLOADS = 'automatic'
    $env:PYTHONIOENCODING = 'utf-8'
    $env:PYTHONUTF8 = '1'
    $env:JUSIC_LYRICS_HOME = $HomeDir
    Remove-Item Env:\VIRTUAL_ENV -ErrorAction SilentlyContinue
    Remove-Item Env:\PYTHONHOME -ErrorAction SilentlyContinue
    Remove-Item Env:\PYTHONPATH -ErrorAction SilentlyContinue

    Install-Uv
    Install-Python

    $gpu = Find-NvidiaGpu
    if ($gpu) { Send-Progress 'gpu' "Found $gpu" } else { Send-Progress 'gpu' 'No NVIDIA graphics card found' }

    $torchArgs = Install-Torch $gpu
    Install-Packages $torchArgs
    Repair-Torch $gpu $torchArgs
    Install-Ffmpeg
    Test-Engine
    Send-Progress 'done' 'The lyrics engine is installed'
} catch {
    $message = $_.Exception.Message
    if (-not $message) { $message = [string]$_ }
    Write-Log ('FAILED in step ' + $script:Step + ': ' + $message)
    Write-Log ($_.ScriptStackTrace)
    try {
        $obj = New-Object PSObject -Property ([ordered]@{ event = 'setup'; step = 'error'; message = $message })
        [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
    } catch { }
    [Console]::Error.WriteLine('SetupError: ' + ($message -replace '\s+', ' '))
    [Console]::Error.Flush()
    $exitCode = 1
} finally {
    if ($script:Log) { try { $script:Log.Dispose() } catch { } }
}
exit $exitCode
