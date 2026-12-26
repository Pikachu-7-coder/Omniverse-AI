# Generates assets/icon.png and assets/icon.ico from the high-resolution source icon (assets/icon-source.png).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$assets = Join-Path $root 'assets'
$sourcePath = Join-Path $assets 'icon-source.png'
if (-not (Test-Path $sourcePath)) { throw "Source icon not found: $sourcePath" }

function Resize-Bitmap([System.Drawing.Image]$img, [int]$width, [int]$height) {
    $bmp = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.DrawImage($img, 0, 0, $width, $height)
    $g.Dispose()
    return $bmp
}

# Step down by halves so small icon sizes retain clean detail.
function Resize-Square([System.Drawing.Image]$img, [int]$size) {
    $cur = New-Object System.Drawing.Bitmap($img)
    try {
        while ($cur.Width -gt $size * 2) {
            $half = [Math]::Max($size, [int][Math]::Floor($cur.Width / 2))
            $next = Resize-Bitmap $cur $half $half
            $cur.Dispose()
            $cur = $next
        }
        return (Resize-Bitmap $cur $size $size)
    } finally {
        $cur.Dispose()
    }
}

# Builds a standard 32-bit BMP/DIB ICO frame (bottom-up BGRA + zero AND mask).
function New-IcoFrame([System.Drawing.Bitmap]$bmp) {
    $sz = $bmp.Width
    $maskRow = [int][Math]::Ceiling($sz / 32.0) * 4
    $xorSize = $sz * $sz * 4
    $andSize = $maskRow * $sz
    $frame = New-Object byte[] (40 + $xorSize + $andSize)

    $rect = [System.Drawing.Rectangle]::new(0, 0, $sz, $sz)
    $bits = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $pixels = New-Object byte[] ($bits.Stride * $sz)
    try {
        [System.Runtime.InteropServices.Marshal]::Copy($bits.Scan0, $pixels, 0, $pixels.Length)
    } finally {
        $bmp.UnlockBits($bits)
    }

    $bw = New-Object System.IO.BinaryWriter((New-Object System.IO.MemoryStream($frame, $true)))
    $bw.Write([uint32]40)                       # BITMAPINFOHEADER.biSize
    $bw.Write([int32]$sz)                       # biWidth
    $bw.Write([int32]($sz * 2))                 # biHeight (XOR + AND)
    $bw.Write([uint16]1)                        # biPlanes
    $bw.Write([uint16]32)                       # biBitCount
    $bw.Write([uint32]0)                        # biCompression = BI_RGB
    $bw.Write([uint32]($xorSize + $andSize))    # biSizeImage
    $bw.Write([int32]0); $bw.Write([int32]0); $bw.Write([uint32]0); $bw.Write([uint32]0)

    for ($y = $sz - 1; $y -ge 0; $y--) {
        [Array]::Copy($pixels, $y * $bits.Stride, $frame, 40 + (($sz - 1 - $y) * $sz * 4), $sz * 4)
    }
    # Remaining AND mask bytes are already zero (opaque).
    $bw.Flush()
    return ,$frame
}

$source = [System.Drawing.Image]::FromFile($sourcePath)
try {
    $png = Resize-Square $source 256
    $png.Save((Join-Path $assets 'icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)

    # Build a multi-size .ico (16, 32, 48, 64, 128, 256).
    $sizes = @(16, 32, 48, 64, 128, 256)
    $images = @()
    foreach ($sz in $sizes) {
        $b = Resize-Square $source $sz
        try { $images += ,(New-IcoFrame $b) } finally { $b.Dispose() }
    }

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    for ($i = 0; $i -lt $sizes.Count; $i++) {
        $sz = $sizes[$i]
        $bytes = $images[$i]
        $bw.Write([byte]$(if ($sz -eq 256) { 0 } else { $sz }))
        $bw.Write([byte]$(if ($sz -eq 256) { 0 } else { $sz }))
        $bw.Write([byte]0); $bw.Write([byte]0)
        $bw.Write([uint16]1); $bw.Write([uint16]32)
        $bw.Write([uint32]$bytes.Length); $bw.Write([uint32]$offset)
        $offset += $bytes.Length
    }
    foreach ($bytes in $images) { $bw.Write($bytes) }
    $bw.Flush()
    [System.IO.File]::WriteAllBytes((Join-Path $assets 'icon.ico'), $ms.ToArray())
    $ms.Dispose()
    $png.Dispose()
} finally {
    $source.Dispose()
}
Write-Host 'Generated assets/icon.png and assets/icon.ico from assets/icon-source.png'
