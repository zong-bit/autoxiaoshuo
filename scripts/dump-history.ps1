$h = Invoke-RestMethod -Uri "http://127.0.0.1:8188/history" -TimeoutSec 10
foreach ($prop in $h.PSObject.Properties) {
  $id = $prop.Name
  $val = $prop.Value
  Write-Output "==== prompt $id ===="
  Write-Output "status: $($val.status.status_str)"
  if ($val.prompt) {
    $types = @()
    $i = 0
    foreach ($np in $val.prompt.PSObject.Properties) {
      $types += "$($np.Name):$($np.Value.class_type)"
      $i++
      if ($i -ge 8) { break }
    }
    Write-Output ("nodes: " + ($types -join "  "))
  }
  foreach ($m in $val.status.messages) {
    if ($m[0].type -eq "execution_error") {
      $e = $m[1]
      Write-Output "  ERROR node_type=$($e.node_type) exc=$($e.exception_type): $($e.exception_message)"
    }
  }
}