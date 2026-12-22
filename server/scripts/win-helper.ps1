# agenthub - Windows helper. Long-lived process driven by the server (src/win32/helper.ts).
# Protocol: one JSON request per line on stdin  {"id":1,"cmd":"displays",...}
#           one JSON answer per line on stdout  {"id":1,"ok":true,"data":...} or {"id":1,"ok":false,"error":"..."}
# Keep this file ASCII only: Windows PowerShell 5.1 reads files without BOM as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true

$script:nativeReady = $false
function Initialize-Native {
  if ($script:nativeReady) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class HubNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m, int type, out uint x, out uint y);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT v, int size);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO i);
  [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, IntPtr e);

  public static void Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    // Windows only lets the process that received the last input change the foreground window: a tap on ALT counts
    keybd_event(0x12, 0, 0, IntPtr.Zero);
    keybd_event(0x12, 0, 2, IntPtr.Zero);
    SetForegroundWindow(h);
  }

  public static void DpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
    SetProcessDPIAware();
  }
  public static double ScaleAt(int x, int y) {
    try {
      uint dx, dy;
      POINT p; p.X = x; p.Y = y;
      if (GetDpiForMonitor(MonitorFromPoint(p, 2), 0, out dx, out dy) == 0) return dx / 96.0;
    } catch (Exception) { }
    return 1.0;
  }
  public static uint IdleMs() {
    LASTINPUTINFO i = new LASTINPUTINFO();
    i.cbSize = (uint)Marshal.SizeOf(i);
    if (!GetLastInputInfo(ref i)) return uint.MaxValue;
    return unchecked((uint)Environment.TickCount - i.dwTime);
  }
  public static RECT Bounds(IntPtr h) {
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, 16) == 0 && r.Right > r.Left) return r;
    GetWindowRect(h, out r);
    return r;
  }
  public static RECT FullRect(IntPtr h) { RECT r; GetWindowRect(h, out r); return r; }
  public class Win { public long id; public int pid; public string title; public int x, y, width, height; }
  public static List<Win> List(bool minimized = false) {
    List<Win> res = new List<Win>();
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      if (!IsWindowVisible(h) || (IsIconic(h) && !minimized)) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
      int cloaked = 0;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      StringBuilder sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      if (sb.Length == 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      RECT r = Bounds(h);
      Win w = new Win();
      w.id = h.ToInt64(); w.pid = (int)pid; w.title = sb.ToString();
      w.x = r.Left; w.y = r.Top; w.width = r.Right - r.Left; w.height = r.Bottom - r.Top;
      res.Add(w);
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
'@
  [HubNative]::DpiAware() # before System.Windows.Forms loads, so that sizes are real pixels
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
  $script:nativeReady = $true
}

function Get-Displays {
  Initialize-Native
  $i = 0
  $list = @()
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $i++
    $b = $s.Bounds
    $k = [HubNative]::ScaleAt($b.X + 1, $b.Y + 1)
    $list += [ordered]@{
      id = $i; name = ($s.DeviceName -replace '^\\\\\.\\', ''); main = [bool]$s.Primary
      x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height
      pixelWidth = $b.Width; pixelHeight = $b.Height; scale = $k
    }
  }
  , @($list | Sort-Object { -not $_.main })
}

function Get-Windows {
  Initialize-Native
  $names = @{}
  $list = @()
  foreach ($w in [HubNative]::List($false)) {
    if (-not $names.ContainsKey($w.pid)) {
      $app = ''
      try {
        $p = Get-Process -Id $w.pid -ErrorAction Stop
        try { $app = $p.MainModule.FileVersionInfo.FileDescription } catch { }
        if (-not $app) { $app = $p.ProcessName }
      } catch { }
      $names[$w.pid] = "$app".Trim()
    }
    $list += [ordered]@{ id = $w.id; app = $names[$w.pid]; pid = $w.pid; title = $w.title; x = $w.x; y = $w.y; width = $w.width; height = $w.height }
  }
  , $list
}

function Save-Shot($req) {
  Initialize-Native
  $bmp = $null; $out = $null
  try {
    if ($req.window) {
      $h = [IntPtr][long]$req.window
      if (-not [HubNative]::IsWindow($h)) { throw 'window_gone' }
      $r = [HubNative]::FullRect($h)
      $w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
      if ($w -le 0 -or $ht -le 0) { throw 'window_gone' }
      $bmp = New-Object System.Drawing.Bitmap($w, $ht)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $hdc = $g.GetHdc()
        try { $done = [HubNative]::PrintWindow($h, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
        if (-not $done) { $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size) }
      } finally { $g.Dispose() }
    } else {
      $screens = [System.Windows.Forms.Screen]::AllScreens
      $s = $screens[[int]$req.display - 1]
      if (-not $s) { throw 'display_gone' }
      $b = $s.Bounds
      $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
        if ($req.cursor) {
          $c = [System.Windows.Forms.Cursor]::Position
          $rect = New-Object System.Drawing.Rectangle(($c.X - $b.X), ($c.Y - $b.Y), 32, 32)
          [System.Windows.Forms.Cursors]::Default.Draw($g, $rect)
        }
      } finally { $g.Dispose() }
    }
    $out = $bmp
    if ($bmp.Width -gt [int]$req.maxWidth) {
      $nw = [int]$req.maxWidth
      $nh = [Math]::Max(1, [int][Math]::Round($bmp.Height * $nw / $bmp.Width))
      $out = New-Object System.Drawing.Bitmap($nw, $nh)
      $g2 = [System.Drawing.Graphics]::FromImage($out)
      try {
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g2.DrawImage($bmp, 0, 0, $nw, $nh)
      } finally { $g2.Dispose() }
    }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$req.quality)
    $out.Save([string]$req.out, $codec, $ep)
    @{ width = $out.Width; height = $out.Height }
  } finally {
    if ($out -and -not [object]::ReferenceEquals($out, $bmp)) { $out.Dispose() }
    if ($bmp) { $bmp.Dispose() }
  }
}

function Get-Apps {
  $list = @()
  try {
    foreach ($a in (Get-StartApps -ErrorAction Stop)) {
      # help files, web links and uninstallers are not apps
      if ($a.AppID -match '^https?://|\.(chm|url|txt|html?|pdf)$' -or $a.Name -match '(?i)uninstall|desinstall') { continue }
      $list += [ordered]@{ name = $a.Name; path = "shell:AppsFolder\$($a.AppID)" }
    }
  } catch { }
  if ($list.Count -eq 0) {
    foreach ($dir in @([Environment]::GetFolderPath('CommonPrograms'), [Environment]::GetFolderPath('Programs'))) {
      if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
      foreach ($f in (Get-ChildItem -LiteralPath $dir -Recurse -Filter *.lnk -ErrorAction SilentlyContinue)) {
        if ($f.BaseName -match '(?i)uninstall|desinstall') { continue }
        $list += [ordered]@{ name = $f.BaseName; path = $f.FullName }
      }
    }
  }
  , $list
}

function Set-Focus($req) {
  Initialize-Native
  $all = [HubNative]::List($true)
  $hit = $all | Where-Object { @($req.pids) -contains $_.pid } | Select-Object -First 1
  if (-not $hit -and $req.title) { $hit = $all | Where-Object { $_.title -eq $req.title } | Select-Object -First 1 }
  if (-not $hit) { return $false }
  [HubNative]::Focus([IntPtr]$hit.id)
  $true
}

function Get-RunningNames {
  $set = @{}
  foreach ($p in (Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })) {
    $set[$p.ProcessName.ToLowerInvariant()] = $true
    try { $d = $p.MainModule.FileVersionInfo.FileDescription; if ($d) { $set[$d.Trim().ToLowerInvariant()] = $true } } catch { }
  }
  , @($set.Keys)
}

function Get-Gpu {
  if (-not $script:gpuName) {
    $v = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Sort-Object AdapterRAM -Descending | Select-Object -First 1
    $script:gpuName = if ($v) { "$($v.Name)" } else { 'GPU' }
  }
  $use = $null
  try {
    # CIM class rather than Get-Counter: counter names are translated on non-English Windows
    $rows = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop
    $sum = @{}
    foreach ($r in $rows) {
      if ($r.Name -match '(luid_\w+?_phys_\d+_eng_\d+)') { $sum[$Matches[1]] = [double]$sum[$Matches[1]] + [double]$r.UtilizationPercentage }
    }
    if ($sum.Count) { $use = [Math]::Min(100, ($sum.Values | Measure-Object -Maximum).Maximum) }
  } catch { }
  @{ name = $script:gpuName; usagePercent = $use }
}

function Get-Procs($req) {
  $ids = @($req.pids | ForEach-Object { [int]$_ })
  $list = @()
  if ($ids.Count) {
    $filter = ($ids | ForEach-Object { "ProcessId=$_" }) -join ' OR '
    foreach ($p in (Get-CimInstance Win32_Process -Filter $filter)) {
      $list += [ordered]@{ pid = [int]$p.ProcessId; name = "$($p.Name)"; command = "$($p.CommandLine)" }
    }
  }
  , $list
}

while ($null -ne ($line = $stdin.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $id = 0
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $data = switch ($req.cmd) {
      'ping' { 'pong' }
      'displays' { Get-Displays }
      'windows' { Get-Windows }
      'shot' { Save-Shot $req }
      'apps' { Get-Apps }
      'running' { Get-RunningNames }
      'gpu' { Get-Gpu }
      'procs' { Get-Procs $req }
      'focus' { Set-Focus $req }
      'idle' { Initialize-Native; [HubNative]::IdleMs() }
      'open' { if ($req.args) { Start-Process -FilePath $req.target -ArgumentList $req.args } else { Start-Process -FilePath $req.target }; $true }
      # the request lasts as long as this process: nothing to undo when the server stops
      'awake' { Initialize-Native; [void][HubNative]::SetThreadExecutionState([uint32]'0x80000001'); $true }
      default { throw "unknown command $($req.cmd)" }
    }
    $res = @{ id = $id; ok = $true; data = $data }
  } catch {
    $res = @{ id = $id; ok = $false; error = "$($_.Exception.Message)" }
  }
  $stdout.WriteLine((ConvertTo-Json -InputObject $res -Depth 6 -Compress))
}
