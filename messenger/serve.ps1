# Локальный сервер для мессенджера (Windows PowerShell, без Python и Node).
# Запуск: правый клик по файлу → «Запустить с помощью PowerShell»,
# либо в терминале: powershell -ExecutionPolicy Bypass -File .\serve.ps1

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = 8000
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://localhost:$port/")
$listener.Start()

Write-Host "Пульс доступен по адресу: http://localhost:$port"
Write-Host "Для остановки нажмите Ctrl+C"

try {
    while ($listener.IsListening) {
        $context = $listener.GetContext()
        $relative = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath.TrimStart('/'))
        if ([string]::IsNullOrWhiteSpace($relative)) { $relative = 'index.html' }

        $file = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($root, $relative))
        $allowed = $file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)

        if (-not $allowed -or -not [System.IO.File]::Exists($file)) {
            $context.Response.StatusCode = 404
            $bytes = [System.Text.Encoding]::UTF8.GetBytes('Not found')
            $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        } else {
            $mime = switch ([System.IO.Path]::GetExtension($file).ToLowerInvariant()) {
                '.html' { 'text/html; charset=utf-8' }
                '.css'  { 'text/css; charset=utf-8' }
                '.js'   { 'text/javascript; charset=utf-8' }
                '.json' { 'application/json; charset=utf-8' }
                '.svg'  { 'image/svg+xml' }
                default { 'application/octet-stream' }
            }
            $context.Response.ContentType = $mime
            $bytes = [System.IO.File]::ReadAllBytes($file)
            $context.Response.ContentLength64 = $bytes.Length
            $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        }
        $context.Response.Close()
    }
} finally {
    $listener.Stop()
    $listener.Close()
}
