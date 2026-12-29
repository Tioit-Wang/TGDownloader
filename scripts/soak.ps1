# Windows PowerShell 5.1+. Records desktop process counters only, never credentials or paths.
[CmdletBinding(DefaultParameterSetName='Monitor')]
param(
    [Parameter(Mandatory,ParameterSetName='Monitor')][ValidateSet(24,72)][int]$Hours,
    [Parameter(Mandatory,ParameterSetName='Monitor')][string]$OutputFile,
    [Parameter(Mandatory,ParameterSetName='Test')][switch]$SelfTest
)
$ErrorActionPreference='Stop'
function Record-Process($Process,[string]$Path,[int]$TargetMs,[int]$IntervalMs,[string]$Mode) {
    $start=$Process.StartTime.ToUniversalTime().Ticks
    $stream=[IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    try {
        $writer=[IO.StreamWriter]::new($stream,[Text.UTF8Encoding]::new($false))
        $writer.AutoFlush=$true
        $clock=[Diagnostics.Stopwatch]::StartNew()
        $last=0L; $gaps=0; $samples=0; $peak=0L
        do {
            $Process.Refresh()
            if ($Process.HasExited -or $Process.StartTime.ToUniversalTime().Ticks -ne $start) {throw 'PROCESS_EXITED'}
            $elapsed=$clock.ElapsedMilliseconds
            $private=$Process.PrivateMemorySize64
            if ($samples -eq 0) {$initial=$private}
            $peak=[Math]::Max($peak,$private)
            $gap=$elapsed-$last
            if ($gap -gt 2*$IntervalMs) {$gaps++}
            $samples++
            $writer.WriteLine(([ordered]@{kind='sample';mode=$Mode;utc=[DateTime]::UtcNow.ToString('o');elapsedMs=$elapsed;gapMs=$gap;privateBytes=$private;workingSetBytes=$Process.WorkingSet64;handles=$Process.HandleCount;cpuMs=[long]$Process.TotalProcessorTime.TotalMilliseconds} | ConvertTo-Json -Compress))
            $last=$elapsed
            if ($elapsed -ge $TargetMs) {break}
            $wait=[int][Math]::Min([long]$IntervalMs,($TargetMs-$elapsed))
            if ($Process.WaitForExit($wait)) {throw 'PROCESS_EXITED'}
        } while ($true)
        $summary=[ordered]@{kind='summary';mode=$Mode;targetMs=$TargetMs;elapsedMs=$last;samples=$samples;gaps=$gaps;privateDelta=$private-$initial;peakPrivate=$peak;status='DURATION_ONLY'}
        if ($gaps) {$summary.status='REVIEW_GAPS'}
        $writer.WriteLine(($summary | ConvertTo-Json -Compress))
        return $summary
    } catch {
        if ($writer) {
            $reason=if ($_.Exception.Message -eq 'PROCESS_EXITED') {'PROCESS_EXITED'} else {'SAMPLING_ERROR'}
            $writer.WriteLine((@{kind='aborted';mode=$Mode;reason=$reason} | ConvertTo-Json -Compress))
        }
        throw
    } finally {
        if ($writer) {$writer.Dispose()}
        $stream.Dispose()
    }
}
if ($SelfTest) {
    $base=if ($env:PI_SCRATCH_DIR) {$env:PI_SCRATCH_DIR} else {[IO.Path]::GetTempPath()}
    $file=Join-Path $base ("soak-"+[guid]::NewGuid()+'.jsonl')
    try {
        $me=Get-Process -Id $PID
        $result=Record-Process $me $file 1200 300 'SELF_TEST'
        $rows=@(Get-Content -LiteralPath $file | ForEach-Object {ConvertFrom-Json $_})
        if ($result.samples -lt 3 -or $result.elapsedMs -lt 1200 -or $rows.Count -ne $result.samples+1 -or $rows[-1].kind -ne 'summary' -or $rows[0].workingSetBytes -le 0 -or $result.peakPrivate -le 0) {throw 'Invalid samples'}
        $result | ConvertTo-Json -Compress
        $hash=(Get-FileHash -LiteralPath $file).Hash
        try {Record-Process $me $file 1 1 'SELF_TEST';throw 'Overwrite allowed'} catch [IO.IOException] {}
        if ((Get-FileHash -LiteralPath $file).Hash -ne $hash) {throw 'Overwritten'}
        'PASS real PowerShell counters, JSONL summary, existing file preserved'
        $child=Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList '-NoProfile -NonInteractive -Command "Start-Sleep -Milliseconds 500"' -PassThru -WindowStyle Hidden
        try {Record-Process $child "$file.exit" 10000 1000 'SELF_TEST';throw 'Exit missed'} catch {if ($_.Exception.Message -ne 'PROCESS_EXITED') {throw}}
        $end=Get-Content -LiteralPath "$file.exit" -Tail 1 | ConvertFrom-Json
        if ($end.kind -ne 'aborted' -or $end.reason -ne 'PROCESS_EXITED') {throw 'Expected abort marker'}
        'PASS child exit aborts recording; no duration credit'
    } finally {Remove-Item -LiteralPath $file,"$file.exit" -ErrorAction SilentlyContinue}
    return
}
$apps=@(Get-Process -Name tg-downloader -ErrorAction SilentlyContinue)
if ($apps.Count -ne 1) {throw 'Expected one running TG Downloader desktop process'}
$dest=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputFile)
Record-Process $apps[0] $dest ($Hours*3600000) 60000 "${Hours}h" | ConvertTo-Json -Compress
