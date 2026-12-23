# Hentikan Abot (semua proses node yang menjalankan index.js).
$bots = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match '(^|\s|")index\.js(\s|"|$)' }

if (-not $bots) {
    Write-Host 'Abot tidak sedang jalan.'
    exit 0
}

foreach ($bot in $bots) {
    Stop-Process -Id $bot.ProcessId -Force
    Write-Host "Abot dihentikan. PID: $($bot.ProcessId)"
}
