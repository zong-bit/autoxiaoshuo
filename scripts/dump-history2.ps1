$resp = Invoke-WebRequest -Uri "http://127.0.0.1:8188/history" -TimeoutSec 10 -UseBasicParsing
$h = $resp.Content | ConvertFrom-Json
$h.PSObject.Properties | ForEach-Object {
  $id = $_.Name
  $val = $_.Value
  Write-Output "==== prompt $id ===="
  Write-Output "status: $($val.status.status_str)"
  if ($val.prompt) {
    $types = @()
    $i = 0
    $val.prompt.PSObject.Properties | ForEach-Object {
      $types += "$($_.Name):$($_.Value.class_type)"
      $i++
      if ($i -ge 10) { return }
    }
    Write-Output ("nodes: " + ($types -join "  "))
  }
  $val.status.messages | ForEach-Object {
    if ($_.type -eq "execution_error") {
      $e = $_.data
      Write-Output "  ERROR node_type=$($e.node_type) exc=$($e.exception_type)"
      Write-Output "  MSG: $($e.exception_message)"
    }
  }
}