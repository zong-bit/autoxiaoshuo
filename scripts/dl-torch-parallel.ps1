# 并行分段下载 torch wheel（绕过单连接限速），然后合并
$url = "https://mirrors.aliyun.com/pytorch-wheels/cu130/torch-2.10.0%2Bcu130-cp312-cp312-win_amd64.whl"
$outdir = "W:\data\tmp\wm_room\torch_dl"
$final = Join-Path $outdir "torch_parallel.whl"
$n = 8

# 获取精确 size
$head = Invoke-WebRequest -Uri $url -Method Head -UseBasicParsing
$total = [long]$head.Headers["Content-Length"]
Write-Output "total=$total bytes"

# 清理旧文件
Get-ChildItem $outdir -Filter "part_*" -ErrorAction SilentlyContinue | Remove-Item -Force
Remove-Item $final -ErrorAction SilentlyContinue

$size = [math]::Ceiling($total / [double]$n)
$procs = @()
for ($i = 0; $i -lt $n; $i++) {
    $start = [long]($i * $size)
    $end = [long][math]::Min($start + $size - 1, $total - 1)
    $part = Join-Path $outdir "part_$i"
    $curlArgs = @("-s", "-L", "--retry", "5", "-r", "$start-$end", "-o", $part, $url)
    $p = Start-Process -FilePath "curl.exe" -ArgumentList $curlArgs -PassThru -WindowStyle Hidden
    $procs += @{Id = $p.Id; Part = $part; Start = $start; End = $end}
    Write-Output "started part_$i range=$start-$end pid=$($p.Id)"
}
Start-Sleep -Seconds 2
Get-Process curl -ErrorAction SilentlyContinue | Wait-Process -Timeout 1200 -ErrorAction SilentlyContinue

# 检查每个 part 大小
$ok = $true
foreach ($pr in $procs) {
    if (Test-Path $pr.Part) {
        $sz = (Get-Item $pr.Part).Length
        $exp = $pr.End - $pr.Start + 1
        $status = if ($sz -eq $exp) { "OK" } else { "MISMATCH ($sz/$exp)" }
        Write-Output "$($pr.Part.Split('\')[-1]): $sz bytes  $status"
        if ($sz -ne $exp) { $ok = $false }
    } else {
        Write-Output "$($pr.Part): MISSING"
        $ok = $false
    }
}
if (-not $ok) { Write-Output "SOME PARTS INCOMPLETE"; exit 1 }

# 合并 part_0 + part_1 + ...
$cmd = "/c copy /b " + (($procs | ForEach-Object { $_.Part }) -join "+") + " $final"
cmd.exe $cmd
$fsz = if (Test-Path $final) { (Get-Item $final).Length } else { 0 }
Write-Output "merged: $fsz bytes (expected $total)"
if ($fsz -eq $total) { Write-Output "TORCH_PARALLEL_COMPLETE" } else { Write-Output "MERGE_FAILED" }