# Print the PDF through the selected Windows driver so its per-job settings take effect.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Length -eq 1
}
$asResult = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }
$asAction = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' }
function Await-Result($operation, $resultType) {
    $task = $asResult.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.Wait()
    $task.Result
}
$file = Await-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:JETPRINT_FILE)) ([Windows.Storage.StorageFile])
$pdf = Await-Result ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$doc = New-Object Drawing.Printing.PrintDocument
try {
    $doc.PrintController = New-Object Drawing.Printing.StandardPrintController
    $doc.DocumentName = $file.Name
    $printer = $doc.PrinterSettings
    $printer.PrinterName = $env:JETPRINT_QUEUE
    if (!$printer.IsValid) { throw 'The requested Windows print queue is unavailable.' }
    $printer.Copies = [int16]$env:JETPRINT_COPIES
    $printer.Collate = $true
    $duplex = $env:JETPRINT_SIDES -eq '2-sided'
    if ($duplex -and !$printer.CanDuplex) { throw 'The driver does not support automatic duplex.' }
    $printer.Duplex = if (!$duplex) { 'Simplex' } elseif ($env:JETPRINT_ORIENTATION -eq 'landscape') { 'Horizontal' } else { 'Vertical' }
    $paper = $printer.PaperSizes | Where-Object { $_.Kind -eq $env:JETPRINT_SIZE -or $_.PaperName -eq $env:JETPRINT_SIZE } | Select-Object -First 1
    if (!$paper) { throw "The Windows driver does not offer $env:JETPRINT_SIZE paper." }
    $doc.DefaultPageSettings.PaperSize = $paper
    $doc.DefaultPageSettings.Landscape = $env:JETPRINT_ORIENTATION -eq 'landscape'
    $doc.DefaultPageSettings.Color = $env:JETPRINT_COLOR -eq 'true'
    $script:pageIndex = 0
    $doc.add_PrintPage({
        param($sender,$event)
        $page = $pdf.GetPage($script:pageIndex)
        $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
        try {
            $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
            $options.DestinationWidth = [uint32]($page.Size.Width * 300 / 96)
            $task = $asAction.Invoke($null,@($page.RenderToStreamAsync($stream,$options)))
            $task.Wait()
            $stream.Seek(0)
            $inputStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
            $image = [Drawing.Image]::FromStream($inputStream)
            try {
                $bounds = $event.PageBounds
                $scale = [Math]::Min($bounds.Width / $image.Width, $bounds.Height / $image.Height)
                $w = $image.Width * $scale
                $h = $image.Height * $scale
                $event.Graphics.TranslateTransform(-$event.PageSettings.HardMarginX,-$event.PageSettings.HardMarginY)
                $event.Graphics.DrawImage($image,[single](($bounds.Width-$w)/2),[single](($bounds.Height-$h)/2),[single]$w,[single]$h)
            } finally { $image.Dispose(); $inputStream.Dispose() }
        } finally { $page.Dispose(); $stream.Dispose() }
        $script:pageIndex++
        $event.HasMorePages = $script:pageIndex -lt $pdf.PageCount
    })
    $doc.Print()
} finally { $doc.Dispose() }
