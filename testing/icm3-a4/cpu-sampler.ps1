# Author: Partner-Opus 2026-11-06T06:20-06:00 — A4 machine-load sampler (CPU %, available MB every 10 s). Test-only.
$out = 'C:\ai-work\testing\_test-runs\icm3-a4-main\results\cpu-sampler.ndjson'
while ($true) {
  try {
    $c = (Get-Counter '\Processor(_Total)\% Processor Time','\Memory\Available MBytes' -SampleInterval 10 -MaxSamples 1).CounterSamples
    Add-Content -LiteralPath $out -Value (@{ t = (Get-Date).ToString('o'); cpu = [math]::Round($c[0].CookedValue,1); availMB = [int]$c[1].CookedValue } | ConvertTo-Json -Compress)
  } catch { Start-Sleep -Seconds 10 }
}
