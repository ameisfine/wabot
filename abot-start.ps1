# Jalankan Abot di latar belakang. Bot tetap hidup walau terminal ini ditutup.
# Bot lama dihentikan dulu supaya tidak ada dua bot jalan bersamaan.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

& (Join-Path $root 'abot-stop.ps1')

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    Write-Host 'Node.js tidak ditemukan di PATH.'
    exit 1
}

$process = Start-Process -FilePath $node -ArgumentList 'index.js' `
    -WorkingDirectory $root -WindowStyle Hidden -PassThru

Start-Sleep -Seconds 3
if ($process.HasExited) {
    Write-Host "Abot gagal start (kode keluar $($process.ExitCode)). Cek bot.log."
    exit 1
}
Write-Host "Abot jalan di latar belakang. PID: $($process.Id)"
