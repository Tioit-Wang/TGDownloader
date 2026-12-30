param([int]$AppId, [int]$Port)
$ErrorActionPreference = 'Stop'
# Only accept a listener in this process tree, never another running client.
$children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$AppId"
$owners = @($AppId) + @($children | ForEach-Object { $_.ProcessId })
if ($Port) {
  $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port)
  if (!$listeners.Count) { exit 1 }
  foreach ($l in $listeners) {
    if ($l.LocalAddress -ne '127.0.0.1' -or $l.OwningProcess -notin $owners) { exit 1 }
  }
  exit 0
}
if ($children | Where-Object { $_.Name -eq 'mpv.exe' }) { exit 1 }
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class UnifiedWindows {
  delegate bool Callback(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int owner);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
  public static bool Single(int app, int[] owners) {
    int count=0; bool mpv=false;
    bool success=EnumWindows(delegate(IntPtr h, IntPtr data) {
      int id; GetWindowThreadProcessId(h,out id);
      if(Array.IndexOf(owners,id)>=0 && IsWindowVisible(h)) {
        var name = new StringBuilder(256); GetClassName(h,name,256);
        if(name.ToString().IndexOf("mpv",StringComparison.OrdinalIgnoreCase)>=0) mpv=true;
        if(id==app && name.ToString()!="tooltips_class32") { count++; Console.WriteLine(h.ToInt64()); }
      }
      return true;
    },IntPtr.Zero);
    return success && !mpv && count>=1;
  }
}
'@
if (![UnifiedWindows]::Single($AppId,$owners)) { exit 1 }
