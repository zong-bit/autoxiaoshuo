$pidS = "48dea0c3-7358-489d-ab16-0e2265031eb7"
$h = Invoke-RestMethod -Uri "http://127.0.0.1:8188/history/$pidS" -TimeoutSec 10
$p = $h.$pidS
Write-Output "=== status ==="
Write-Output $p.status.status_str
Write-Output "=== messages ==="
foreach ($m in $p.status.messages) {
  $t = [DateTimeOffset]::FromUnixTimeSeconds([int64]$m[0].time).LocalDateTime
  Write-Output "$($m[0].type) @ $t"
}
Write-Output "=== outputs ==="
Write-Output ($p.outputs | ConvertTo-Json -Depth 8 | Out-String -Width 250)
Write-Output "=== prompt node types (first 12) ==="
$i = 0
foreach ($prop in $p.prompt.PSObject.Properties) {
  if ($i -ge 12) { break }
  Write-Output "$($prop.Name): $($prop.Value.class_type)"
  $i++
}