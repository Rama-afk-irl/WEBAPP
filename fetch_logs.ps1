$BaseUrl = "http://127.0.0.1:8000"
$CookieFile = "$PSScriptRoot\cookies.txt"
$OutFile = "$PSScriptRoot\logs_snapshot.txt"

curl.exe -sf -b $CookieFile "$BaseUrl/api/logs?limit=100&platform=web&format=text" | Out-File -Encoding utf8 $OutFile
Get-Content -Raw $OutFile | Set-Clipboard

Write-Host "Done! Saved to logs_snapshot.txt and copied to clipboard."