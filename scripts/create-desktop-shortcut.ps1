# Creates a Desktop shortcut that launches Omniverse AI as a native Windows desktop app.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$packaged = Join-Path $root 'release\win-unpacked\Omniverse AI.exe'
$devElectron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$main = Join-Path $root 'src\electron-main.cjs'
$icon = Join-Path $root 'assets\icon.ico'
$bundle = Join-Path $root 'dist\omniverse-server.cjs'

if (Test-Path $packaged) {
    $target = $packaged
    $arguments = ''
    $workDir = Split-Path $packaged
    $shortcutIcon = $packaged
    $mode = 'packaged desktop app'
} else {
    if (-not (Test-Path $devElectron)) { throw 'Electron is not installed. Run: npm install' }
    if (-not (Test-Path $bundle)) {
        Write-Host 'Building embedded server bundle...'
        Push-Location $root
        try { node scripts\bundle-backend.mjs } finally { Pop-Location }
    }
    $target = $devElectron
    $arguments = "`"$main`""
    $workDir = $root
    $shortcutIcon = $icon
    $mode = 'development desktop app'
}

function Write-Shortcut([string]$path) {
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $s.TargetPath = $target
    $s.Arguments = $arguments
    $s.WorkingDirectory = $workDir
    $s.IconLocation = $shortcutIcon
    $s.Description = 'Omniverse AI — Multi-Model AI Router'
    $s.Save()
}

$desktop = [Environment]::GetFolderPath('Desktop')
$desktopShortcut = Join-Path $desktop 'Omniverse AI.lnk'
Write-Shortcut $desktopShortcut

$startMenu = Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs'
if (Test-Path $startMenu) { Write-Shortcut (Join-Path $startMenu 'Omniverse AI.lnk') }

Write-Host "Desktop shortcut created ($mode): $desktopShortcut"
