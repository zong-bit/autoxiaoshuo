$resp = Invoke-WebRequest -Uri "http://127.0.0.1:8188/history" -TimeoutSec 10 -UseBasicParsing
$h = $resp.Content | ConvertFrom-Json
$ids = @($h.PSObject.Properties.Name)
foreach ($id in $ids) {
  $val = $h.$id
  Write-Output "==== $id : $($val.status.status_str) ===="
  # node class types
  $nt = @()
  $val.prompt.PSObject.Properties | ForEach-Object { $nt += $_.Value.class_type }
  Write-Output ("nodeTypes(" + $nt.Count + "): " + (($nt | Select-Object -First 6) -join ", "))
  # messages
  foreach ($m in $val.status.messages) {
    $t = $m[0]
    if ($t -is [string]) {
      $d = $m[1]
      if ($t -eq "execution_error") {
        Write-Output "  EXEC_ERR node=$($d.node_type) exc=$($d.exception_type)"
        Write-Output "    $($d.exception_message)"
      } elseif ($t -eq "execution_interrupted" -or $t -eq "execution_cached") {
        Write-Output "  MSG type=$t"
      }
    }
  }
}