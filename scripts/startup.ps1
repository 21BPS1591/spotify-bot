# Makes the bot start, without a window, every time you sign in to Windows.
#   powershell -ExecutionPolicy Bypass -File scripts\startup.ps1            add it
#   powershell -ExecutionPolicy Bypass -File scripts\startup.ps1 -Remove    take it away again
param([switch]$Remove)

$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Spotify Discord Bot.lnk'
if ($Remove) {
    Remove-Item $shortcut -ErrorAction SilentlyContinue
    Write-Host "Removed from Windows startup."
    exit
}

$root = Split-Path $PSScriptRoot -Parent
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
# conhost --headless runs a console program with no window.
$link.TargetPath = Join-Path $env:SystemRoot 'System32\conhost.exe'
$link.Arguments = '--headless cmd /c "' + (Join-Path $root 'scripts\run.cmd') + '"'
$link.WorkingDirectory = $root
$link.Description = 'Spotify Discord Bot'
$link.Save()
Write-Host "Added to Windows startup: $shortcut"
Write-Host "Output goes to logs\bot.log. Stop the bot with scripts\stop.cmd."
