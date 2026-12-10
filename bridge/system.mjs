import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { execFile, spawn } from 'node:child_process'
import { z } from 'zod'

/**
 * Core Windows system controls for Rika / JARVIS.
 *
 * Covers five everyday control surfaces without external PowerShell modules
 * or third-party binaries:
 *   1. Hardware & Audio     — master volume, mute, volume duck/unduck, audio
 *                             output device switching (Core Audio COM),
 *                             screen brightness (WMI), Night Light & Dark Mode.
 *   2. Connectivity & Focus — Wi-Fi, Bluetooth, Airplane Mode (WinRT Radio),
 *                             paired Bluetooth device connect/disconnect
 *                             (bthprops.cpl), Focus Assist / Do Not Disturb (WNF).
 *   3. Power & Session      — lock PC, cancel shutdown, plus confirmation-gated
 *                             sleep, hibernate, restart, shutdown & timers.
 *   4. System Telemetry     — CPU/GPU usage & temps, RAM & top hogs, battery,
 *                             disk space, network hogs, plus confirmation-gated
 *                             process termination with a protected-process list.
 *   5. Universal Media Keys — play/pause, next, previous, stop via Win32 media
 *                             virtual key injection (works across any player).
 *
 * Exposes both `systemServer()` (Claude Agent SDK MCP server) and
 * `createSystemToolkit()` (direct tool declarations + executors for the
 * Gemini function-calling bridge path).
 *
 * Windows only.
 */

export const SYSTEM_READ_TOOLS = new Set([
  'system_volume',
  'system_audio_device',
  'system_display',
  'system_connectivity',
  'system_bluetooth_device',
  'system_media',
  'system_telemetry',
  'system_session',
])

export const SYSTEM_WRITE_TOOLS = new Set([
  'system_power',
  'system_kill_process',
])

const PROTECTED_PROCESSES = new Set([
  'system',
  'idle',
  'registry',
  'memory compression',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'svchost',
  'dwm',
  'fontdrvhost',
  'sihost',
  'explorer',
  'ntoskrnl',
  'audiodg',
  'conhost',
  'taskhostw',
  'securityhealthservice',
  'msmpeng',
  'nissrv',
  'spoolsv',
  'werfault',
])

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export function clampPercent(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, Math.round(n)))
}

export function kelvinTenthsToCelsius(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  // Win32_PerfFormattedData_Counters_ThermalZoneInformation exposes both
  // HighPrecisionTemperature (tenths of Kelvin, e.g. 3342 -> 61.1 C) and
  // Temperature (whole Kelvin, e.g. 334 -> 60.9 C).
  const kelvin = n > 1000 ? n / 10 : n
  const celsius = kelvin - 273.15
  if (celsius < -40 || celsius > 150) return null
  return Math.round(celsius * 10) / 10
}

export function formatDurationMinutes(minutes) {
  const m = Math.round(Number(minutes))
  if (!Number.isFinite(m) || m <= 0) return null
  const hours = Math.floor(m / 60)
  const mins = m % 60
  if (hours === 0) return `${mins} minute${mins === 1 ? '' : 's'}`
  if (mins === 0) return `${hours} hour${hours === 1 ? '' : 's'}`
  return `${hours} hour${hours === 1 ? '' : 's'} ${mins} minute${mins === 1 ? '' : 's'}`
}

/**
 * Normalise Win32_Battery output. Windows reports 71582788 (0x4444444) for
 * EstimatedRunTime whenever the laptop is plugged in or the estimate is
 * unavailable; filtering it prevents nonsensical spoken readouts.
 */
export function parseBatteryInfo(raw) {
  if (!raw || typeof raw !== 'object') return null
  const percent = clampPercent(raw.EstimatedChargeRemaining)
  if (percent === null) return null
  const code = Number(raw.BatteryStatus)
  // Win32_Battery BatteryStatus: 1=Discharging, 2=AC/Plugged in, 3=Fully Charged,
  // 4=Low, 5=Critical, 6=Charging, 7=Charging+High, 8=Charging+Low, 9=Charging+Critical
  const charging = [2, 3, 6, 7, 8, 9].includes(code)
  const status =
    code === 3
      ? 'fully charged'
      : [6, 7, 8, 9].includes(code)
        ? 'charging'
        : code === 2
          ? 'plugged in'
          : 'on battery'
  const runMinutes = Number(raw.EstimatedRunTime)
  const validRunTime =
    !charging &&
    Number.isFinite(runMinutes) &&
    runMinutes > 0 &&
    runMinutes < 10_000 // ~7 days max; filters 71582788 sentinel
  return {
    percent,
    charging,
    status,
    remainingMinutes: validRunTime ? runMinutes : null,
    remainingText: validRunTime ? formatDurationMinutes(runMinutes) : null,
  }
}

const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

const DEVICE_FILLER = new Set(['the', 'my', 'audio', 'output', 'device', 'bluetooth'])

/**
 * Rank named items (audio endpoints, Bluetooth devices) against a spoken query.
 * Exact beats prefix beats substring beats all-words match.
 */
export function matchNamedItem(items, query) {
  const words = norm(query)
    .split(' ')
    .filter((w) => w && !DEVICE_FILLER.has(w))
  const q = words.join(' ')
  if (!q) return []
  const squashed = q.replace(/ /g, '')

  const scored = items
    .map((item) => {
      const n = norm(item.name)
      const flat = n.replace(/ /g, '')
      let score = 0
      if (n === q || flat === squashed) score = 100
      else if (n.startsWith(q) || flat.startsWith(squashed)) score = 80
      else if (n.includes(q) || flat.includes(squashed)) score = 60
      else if (words.every((w) => n.includes(w))) score = 40
      return { item, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)

  if (!scored.length) return []
  const top = scored[0].score
  return scored.filter((x) => x.score >= top - 5).map((x) => x.item)
}

export function isProtectedProcess(name, pid, selfPids = new Set()) {
  if (pid != null && selfPids.has(Number(pid))) return true
  const clean = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, '')
  return PROTECTED_PROCESSES.has(clean)
}

/**
 * Inspect Windows 10/11 CloudStore Night Light binary state.
 * Layout at index 18..24:
 *   OFF (len 41): [18]=0x13, [19..22]=43 42 01 00, [23..24]=D0 0A
 *   ON  (len 43): [18]=0x15, [19..22]=43 42 01 00, [23..24]=10 00, [25..26]=D0 0A
 */
export function isNightLightEnabled(bytes) {
  if (!bytes || bytes.length < 25) return false
  return bytes[18] === 0x15 && bytes[23] === 0x10 && bytes[24] === 0x00
}

/**
 * Produce updated Windows 10/11 CloudStore Night Light binary bytes for the
 * requested enabled state. Returns a new Uint8Array.
 */
export function setNightLightBytes(bytes, enable) {
  const arr = Array.from(bytes)
  if (arr.length < 25) {
    throw new Error('Unexpected Night Light registry format.')
  }
  const currentlyOn = isNightLightEnabled(arr)
  let next
  if (enable && !currentlyOn) {
    next = [...arr.slice(0, 23), 0x10, 0x00, ...arr.slice(23)]
    next[18] = 0x15
  } else if (!enable && currentlyOn) {
    next = [...arr.slice(0, 23), ...arr.slice(25)]
    next[18] = 0x13
  } else {
    next = [...arr]
  }
  // Bump the 5-byte protobuf varint timestamp at indices 10..14 so Windows
  // picks up the registry write immediately.
  for (let i = 10; i < 15 && i < next.length; i++) {
    if (next[i] < 0xfe) {
      next[i] += 1
      break
    }
    next[i] = 0x01
  }
  return Uint8Array.from(next)
}

// ---------------------------------------------------------------------------
// PowerShell runner (safe: -EncodedCommand UTF-16LE + env vars only)
// ---------------------------------------------------------------------------

function runPowerShell(script, envVars = {}, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Windows system controls are only available on Windows.'))
      return
    }
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, ...envVars },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || err.message)
            .trim()
            .split(/\r?\n/)[0]
          reject(new Error(detail || err.message))
          return
        }
        resolve(stdout.trim())
      },
    )
  })
}

async function runPowerShellJson(script, envVars = {}, timeoutMs = 15_000) {
  const out = await runPowerShell(script, envVars, timeoutMs)
  if (!out) return null
  try {
    return JSON.parse(out)
  } catch {
    throw new Error(`Unexpected response from Windows: ${out.slice(0, 160)}`)
  }
}

// ---------------------------------------------------------------------------
// PowerShell scripts (constant strings — zero user interpolation)
// ---------------------------------------------------------------------------

const PS_AUDIO = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class JarvisAudio {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumeratorCom {}

  [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
  class PolicyConfigClientCom {}

  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
  }
  [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection {
    int GetCount(out uint pcDevices);
    int Item(uint nDevice, out IMMDevice ppDevice);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    int OpenPropertyStore(int stgmAccess, out IPropertyStore ppProperties);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    int GetState(out int pdwState);
  }
  [Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    int GetCount(out uint cProps);
    int GetAt(uint iProp, out PROPERTYKEY pkey);
    int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROPERTYKEY { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)]
  struct PROPVARIANT { public ushort vt; public ushort r1; public ushort r2; public ushort r3; public IntPtr p; public IntPtr p2; }

  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
  }

  [Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPolicyConfig {
    int GetMixFormat(string id, IntPtr fmt);
    int GetDeviceFormat(string id, int def, IntPtr fmt);
    int ResetDeviceFormat(string id);
    int SetDeviceFormat(string id, IntPtr fmt, IntPtr mix);
    int GetProcessingPeriod(string id, int def, IntPtr defPeriod, IntPtr minPeriod);
    int SetProcessingPeriod(string id, IntPtr period);
    int GetShareMode(string id, IntPtr mode);
    int SetShareMode(string id, IntPtr mode);
    int GetPropertyValue(string id, IntPtr key, IntPtr val);
    int SetPropertyValue(string id, IntPtr key, IntPtr val);
    int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);
    int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string id, int visible);
  }

  static IAudioEndpointVolume DefaultVolume() {
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
    IMMDevice dev;
    Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
    Guid g = typeof(IAudioEndpointVolume).GUID;
    object obj;
    Marshal.ThrowExceptionForHR(dev.Activate(ref g, 23, IntPtr.Zero, out obj));
    return (IAudioEndpointVolume)obj;
  }

  public static int GetVolume() {
    float lvl;
    Marshal.ThrowExceptionForHR(DefaultVolume().GetMasterVolumeLevelScalar(out lvl));
    return (int)Math.Round(lvl * 100.0);
  }

  public static bool GetMute() {
    bool m;
    Marshal.ThrowExceptionForHR(DefaultVolume().GetMute(out m));
    return m;
  }

  public static void SetVolume(int percent) {
    float f = Math.Max(0f, Math.Min(1f, percent / 100f));
    Guid ctx = Guid.Empty;
    Marshal.ThrowExceptionForHR(DefaultVolume().SetMasterVolumeLevelScalar(f, ref ctx));
  }

  public static void SetMute(bool mute) {
    Guid ctx = Guid.Empty;
    Marshal.ThrowExceptionForHR(DefaultVolume().SetMute(mute, ref ctx));
  }

  public static object[] ListRenderDevices() {
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
    string defId = "";
    try {
      IMMDevice defDev;
      if (en.GetDefaultAudioEndpoint(0, 1, out defDev) == 0 && defDev != null) {
        defDev.GetId(out defId);
      }
    } catch {}
    IMMDeviceCollection col;
    Marshal.ThrowExceptionForHR(en.EnumAudioEndpoints(0, 1, out col));
    uint cnt;
    col.GetCount(out cnt);
    var pkey = new PROPERTYKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
    var list = new List<object>();
    for (uint i = 0; i < cnt; i++) {
      IMMDevice d;
      col.Item(i, out d);
      string id;
      d.GetId(out id);
      IPropertyStore ps;
      d.OpenPropertyStore(0, out ps);
      PROPVARIANT pv;
      ps.GetValue(ref pkey, out pv);
      string name = pv.vt == 31 ? Marshal.PtrToStringUni(pv.p) : id;
      list.Add(new { id = id, name = name, isDefault = (id == defId) });
    }
    return list.ToArray();
  }

  public static void SetDefaultDevice(string id) {
    var pc = (IPolicyConfig)(new PolicyConfigClientCom());
    Marshal.ThrowExceptionForHR(pc.SetDefaultEndpoint(id, 0));
    Marshal.ThrowExceptionForHR(pc.SetDefaultEndpoint(id, 1));
    Marshal.ThrowExceptionForHR(pc.SetDefaultEndpoint(id, 2));
  }
}
"@

$op = $env:JARVIS_SYS_OP
switch ($op) {
  'get' {
    @{ volume = [JarvisAudio]::GetVolume(); muted = [JarvisAudio]::GetMute() } | ConvertTo-Json -Compress
  }
  'set' {
    $lvl = [int]$env:JARVIS_SYS_LEVEL
    [JarvisAudio]::SetVolume($lvl)
    if ($lvl -gt 0 -and [JarvisAudio]::GetMute()) { [JarvisAudio]::SetMute($false) }
    @{ volume = [JarvisAudio]::GetVolume(); muted = [JarvisAudio]::GetMute() } | ConvertTo-Json -Compress
  }
  'change' {
    $cur = [JarvisAudio]::GetVolume()
    $next = [Math]::Max(0, [Math]::Min(100, $cur + [int]$env:JARVIS_SYS_DELTA))
    [JarvisAudio]::SetVolume($next)
    if ($next -gt 0 -and [JarvisAudio]::GetMute()) { [JarvisAudio]::SetMute($false) }
    @{ volume = [JarvisAudio]::GetVolume(); muted = [JarvisAudio]::GetMute() } | ConvertTo-Json -Compress
  }
  'mute' {
    [JarvisAudio]::SetMute($true)
    @{ volume = [JarvisAudio]::GetVolume(); muted = [JarvisAudio]::GetMute() } | ConvertTo-Json -Compress
  }
  'unmute' {
    [JarvisAudio]::SetMute($false)
    @{ volume = [JarvisAudio]::GetVolume(); muted = [JarvisAudio]::GetMute() } | ConvertTo-Json -Compress
  }
  'toggle_mute' {
    $m = -not [JarvisAudio]::GetMute()
    [JarvisAudio]::SetMute($m)
    @{ volume = [JarvisAudio]::GetVolume(); muted = [JarvisAudio]::GetMute() } | ConvertTo-Json -Compress
  }
  'list_devices' {
    $devs = [JarvisAudio]::ListRenderDevices()
    ConvertTo-Json -InputObject @($devs) -Compress
  }
  'set_device' {
    [JarvisAudio]::SetDefaultDevice($env:JARVIS_SYS_ID)
    @{ switched = $true } | ConvertTo-Json -Compress
  }
}
`

const PS_DISPLAY = String.raw`
$ErrorActionPreference = 'Stop'
$op = $env:JARVIS_SYS_OP
$nlPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CloudStore\Store\DefaultAccount\Current\default$windows.data.bluelightreduction.bluelightreductionstate\windows.data.bluelightreduction.bluelightreductionstate'
$themePath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'

function BroadcastThemeChange {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class JarvisThemeNotify {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
  public static void Notify() {
    UIntPtr res;
    SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "ImmersiveColorSet", 2, 1000, out res);
  }
}
"@
  [JarvisThemeNotify]::Notify()
}

switch ($op) {
  'get_brightness' {
    $b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness | Select-Object -First 1
    @{ brightness = [int]$b.CurrentBrightness } | ConvertTo-Json -Compress
  }
  'set_brightness' {
    $lvl = [Math]::Max(0, [Math]::Min(100, [int]$env:JARVIS_SYS_LEVEL))
    $m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | Select-Object -First 1
    Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Brightness = [byte]$lvl; Timeout = [uint32]1 } | Out-Null
    @{ brightness = $lvl } | ConvertTo-Json -Compress
  }
  'change_brightness' {
    $b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness | Select-Object -First 1
    $next = [Math]::Max(0, [Math]::Min(100, [int]$b.CurrentBrightness + [int]$env:JARVIS_SYS_DELTA))
    $m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | Select-Object -First 1
    Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Brightness = [byte]$next; Timeout = [uint32]1 } | Out-Null
    @{ brightness = $next } | ConvertTo-Json -Compress
  }
  'get_dark_mode' {
    $p = Get-ItemProperty -Path $themePath -Name AppsUseLightTheme, SystemUsesLightTheme
    @{ darkMode = ([int]$p.AppsUseLightTheme -eq 0); appsLight = [int]$p.AppsUseLightTheme; systemLight = [int]$p.SystemUsesLightTheme } | ConvertTo-Json -Compress
  }
  'set_dark_mode' {
    $dark = $env:JARVIS_SYS_ENABLED -eq '1'
    $val = if ($dark) { 0 } else { 1 }
    Set-ItemProperty -Path $themePath -Name AppsUseLightTheme -Value $val -Type DWord
    Set-ItemProperty -Path $themePath -Name SystemUsesLightTheme -Value $val -Type DWord
    BroadcastThemeChange
    @{ darkMode = $dark } | ConvertTo-Json -Compress
  }
  'get_night_light_raw' {
    if (-not (Test-Path $nlPath)) { throw 'Night Light registry state was not found.' }
    $bytes = (Get-ItemProperty -Path $nlPath -Name Data).Data
    @{ data = [Convert]::ToBase64String([byte[]]$bytes) } | ConvertTo-Json -Compress
  }
  'set_night_light_raw' {
    if (-not (Test-Path $nlPath)) { throw 'Night Light registry state was not found.' }
    $bytes = [Convert]::FromBase64String($env:JARVIS_SYS_DATA)
    Set-ItemProperty -Path $nlPath -Name Data -Value ([byte[]]$bytes) -Type Binary
    @{ ok = $true } | ConvertTo-Json -Compress
  }
}
`

const PS_CONNECTIVITY = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
})[0]
function Await($op, $type) {
  $t = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $t.Wait()
  return $t.Result
}

[Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Radios.RadioState,Windows.System.Devices,ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Radios.RadioKind,Windows.System.Devices,ContentType=WindowsRuntime] | Out-Null

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class JarvisWnf {
  [DllImport("ntdll.dll")]
  static extern int NtQueryWnfStateData(ref ulong stateName, IntPtr typeId, IntPtr explicitScope, out uint changeStamp, byte[] buffer, ref uint bufferSize);
  [DllImport("ntdll.dll")]
  static extern int NtUpdateWnfStateData(ref ulong stateName, byte[] buffer, uint length, IntPtr typeId, IntPtr explicitScope, uint matchingChangeStamp, bool checkStamp);

  static ulong QuietHours = 0x0D83063EA3BF1C75UL;

  public static int GetFocusAssist() {
    uint stamp = 0; uint size = 4; byte[] buf = new byte[4];
    int status = NtQueryWnfStateData(ref QuietHours, IntPtr.Zero, IntPtr.Zero, out stamp, buf, ref size);
    if (status != 0) return -1;
    return BitConverter.ToInt32(buf, 0);
  }

  public static int SetFocusAssist(int mode) {
    byte[] buf = BitConverter.GetBytes(mode);
    return NtUpdateWnfStateData(ref QuietHours, buf, 4, IntPtr.Zero, IntPtr.Zero, 0, false);
  }
}
"@

function GetRadios {
  Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
}

function SetRadio($kind, $on) {
  $radios = GetRadios
  $r = $radios | Where-Object { $_.Kind -eq $kind } | Select-Object -First 1
  if (-not $r) { throw "No $kind radio was found on this PC." }
  $target = if ($on) { [Windows.Devices.Radios.RadioState]::On } else { [Windows.Devices.Radios.RadioState]::Off }
  $res = Await ($r.SetStateAsync($target)) ([Windows.Devices.Radios.RadioAccessStatus])
  if ($res -ne [Windows.Devices.Radios.RadioAccessStatus]::Allowed) {
    throw "Windows denied radio access ($res)."
  }
  return @{ name = $r.Name; kind = "$($r.Kind)"; state = "$target" }
}

$op = $env:JARVIS_SYS_OP
switch ($op) {
  'status' {
    $radios = GetRadios
    $wifi = $radios | Where-Object { $_.Kind -eq [Windows.Devices.Radios.RadioKind]::WiFi } | Select-Object -First 1
    $bt = $radios | Where-Object { $_.Kind -eq [Windows.Devices.Radios.RadioKind]::Bluetooth } | Select-Object -First 1
    $ssid = $null
    try {
      $wlan = netsh wlan show interfaces 2>$null | Select-String '^\s*SSID\s*:\s*(.+)$' | Select-Object -First 1
      if ($wlan) { $ssid = $wlan.Matches[0].Groups[1].Value.Trim() }
    } catch {}
    $fa = [JarvisWnf]::GetFocusAssist()
    @{
      wifi = if ($wifi) { "$($wifi.State)" } else { 'Unavailable' }
      ssid = $ssid
      bluetooth = if ($bt) { "$($bt.State)" } else { 'Unavailable' }
      focusAssist = $fa
    } | ConvertTo-Json -Compress
  }
  'wifi_set' {
    (SetRadio ([Windows.Devices.Radios.RadioKind]::WiFi) ($env:JARVIS_SYS_ENABLED -eq '1')) | ConvertTo-Json -Compress
  }
  'bluetooth_set' {
    (SetRadio ([Windows.Devices.Radios.RadioKind]::Bluetooth) ($env:JARVIS_SYS_ENABLED -eq '1')) | ConvertTo-Json -Compress
  }
  'airplane_set' {
    $enable = $env:JARVIS_SYS_ENABLED -eq '1'
    $radios = GetRadios
    $results = @()
    foreach ($r in $radios) {
      $target = if ($enable) { [Windows.Devices.Radios.RadioState]::Off } else { [Windows.Devices.Radios.RadioState]::On }
      $res = Await ($r.SetStateAsync($target)) ([Windows.Devices.Radios.RadioAccessStatus])
      $results += @{ name = $r.Name; kind = "$($r.Kind)"; state = "$target"; access = "$res" }
    }
    @{ airplaneMode = $enable; radios = $results } | ConvertTo-Json -Compress
  }
  'dnd_set' {
    $mode = [int]$env:JARVIS_SYS_MODE
    $st = [JarvisWnf]::SetFocusAssist($mode)
    if ($st -ne 0) { throw "Could not change Focus Assist (status $st)." }
    @{ focusAssist = [JarvisWnf]::GetFocusAssist() } | ConvertTo-Json -Compress
  }
}
`

const PS_BLUETOOTH_DEVICES = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class JarvisBt {
  [StructLayout(LayoutKind.Sequential)]
  struct BLUETOOTH_FIND_RADIO_PARAMS { public uint dwSize; }

  [StructLayout(LayoutKind.Sequential)]
  struct BLUETOOTH_DEVICE_SEARCH_PARAMS {
    public uint dwSize;
    [MarshalAs(UnmanagedType.Bool)] public bool fReturnAuthenticated;
    [MarshalAs(UnmanagedType.Bool)] public bool fReturnRemembered;
    [MarshalAs(UnmanagedType.Bool)] public bool fReturnUnknown;
    [MarshalAs(UnmanagedType.Bool)] public bool fReturnConnected;
    [MarshalAs(UnmanagedType.Bool)] public bool fIssueInquiry;
    public byte cTimeoutMultiplier;
    public IntPtr hRadio;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SYSTEMTIME {
    public ushort wYear, wMonth, wDayOfWeek, wDay, wHour, wMinute, wSecond, wMilliseconds;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct BLUETOOTH_DEVICE_INFO {
    public uint dwSize;
    public ulong Address;
    public uint ulClassofDevice;
    [MarshalAs(UnmanagedType.Bool)] public bool fConnected;
    [MarshalAs(UnmanagedType.Bool)] public bool fRemembered;
    [MarshalAs(UnmanagedType.Bool)] public bool fAuthenticated;
    public SYSTEMTIME stLastSeen;
    public SYSTEMTIME stLastUsed;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 248)] public string szName;
  }

  [DllImport("bthprops.cpl", SetLastError = true)]
  static extern IntPtr BluetoothFindFirstRadio(ref BLUETOOTH_FIND_RADIO_PARAMS pbtfrp, out IntPtr phRadio);
  [DllImport("bthprops.cpl", SetLastError = true)]
  static extern bool BluetoothFindRadioClose(IntPtr hFind);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);
  [DllImport("bthprops.cpl", SetLastError = true)]
  static extern IntPtr BluetoothFindFirstDevice(ref BLUETOOTH_DEVICE_SEARCH_PARAMS pbtsp, ref BLUETOOTH_DEVICE_INFO pbtdi);
  [DllImport("bthprops.cpl", SetLastError = true)]
  static extern bool BluetoothFindNextDevice(IntPtr hFind, ref BLUETOOTH_DEVICE_INFO pbtdi);
  [DllImport("bthprops.cpl", SetLastError = true)]
  static extern bool BluetoothFindDeviceClose(IntPtr hFind);
  [DllImport("bthprops.cpl", SetLastError = true)]
  static extern uint BluetoothSetServiceState(IntPtr hRadio, ref BLUETOOTH_DEVICE_INFO pbtdi, ref Guid pGuidService, uint dwServiceFlags);

  static readonly Guid AudioSink = new Guid("0000110B-0000-1000-8000-00805F9B34FB");
  static readonly Guid Handsfree = new Guid("0000111E-0000-1000-8000-00805F9B34FB");

  public static object[] ListDevices() {
    var sp = new BLUETOOTH_DEVICE_SEARCH_PARAMS {
      dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_SEARCH_PARAMS)),
      fReturnAuthenticated = true,
      fReturnRemembered = true,
      fReturnConnected = true,
    };
    var di = new BLUETOOTH_DEVICE_INFO { dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_INFO)) };
    var h = BluetoothFindFirstDevice(ref sp, ref di);
    if (h == IntPtr.Zero) return new object[0];
    var list = new List<object>();
    try {
      do {
        list.Add(new {
          name = di.szName,
          connected = di.fConnected,
          address = di.Address.ToString("X12"),
        });
      } while (BluetoothFindNextDevice(h, ref di));
    } finally {
      BluetoothFindDeviceClose(h);
    }
    return list.ToArray();
  }

  public static object SetAudioConnection(string hexAddr, bool connect) {
    ulong target = Convert.ToUInt64(hexAddr, 16);
    var frp = new BLUETOOTH_FIND_RADIO_PARAMS { dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_FIND_RADIO_PARAMS)) };
    IntPtr hRadio = IntPtr.Zero;
    IntPtr hRadioFind = BluetoothFindFirstRadio(ref frp, out hRadio);
    if (hRadioFind == IntPtr.Zero) {
      return new { ok = false, code = -1, error = "Bluetooth radio is turned off or unavailable." };
    }
    try {
      var sp = new BLUETOOTH_DEVICE_SEARCH_PARAMS {
        dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_SEARCH_PARAMS)),
        fReturnAuthenticated = true,
        fReturnRemembered = true,
        fReturnConnected = true,
        hRadio = hRadio,
      };
      var di = new BLUETOOTH_DEVICE_INFO { dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_INFO)) };
      var h = BluetoothFindFirstDevice(ref sp, ref di);
      if (h == IntPtr.Zero) return new { ok = false, code = -2, error = "No paired Bluetooth devices found." };
      try {
        do {
          if (di.Address == target) {
            uint flag = connect ? 1u : 0u;
            Guid g1 = AudioSink;
            Guid g2 = Handsfree;
            uint r1 = BluetoothSetServiceState(hRadio, ref di, ref g1, flag);
            uint r2 = BluetoothSetServiceState(hRadio, ref di, ref g2, flag);
            if (r1 == 0 || r2 == 0) return new { ok = true, code = 0, name = di.szName };
            if (r1 == 5 || r2 == 5) {
              return new { ok = false, code = 5, error = "Windows blocked changing that Bluetooth audio service without administrator privileges." };
            }
            return new { ok = false, code = (int)r1, error = "Bluetooth connection request failed (Windows error " + r1 + ")." };
          }
        } while (BluetoothFindNextDevice(h, ref di));
      } finally {
        BluetoothFindDeviceClose(h);
      }
      return new { ok = false, code = -3, error = "Device not found." };
    } finally {
      if (hRadio != IntPtr.Zero) CloseHandle(hRadio);
      BluetoothFindRadioClose(hRadioFind);
    }
  }
}
"@

$op = $env:JARVIS_SYS_OP
switch ($op) {
  'list' {
    $devs = [JarvisBt]::ListDevices()
    ConvertTo-Json -InputObject @($devs) -Compress
  }
  'connect' {
    [JarvisBt]::SetAudioConnection($env:JARVIS_SYS_ADDR, $true) | ConvertTo-Json -Compress
  }
  'disconnect' {
    [JarvisBt]::SetAudioConnection($env:JARVIS_SYS_ADDR, $false) | ConvertTo-Json -Compress
  }
}
`

const PS_MEDIA = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class JarvisMedia {
  [DllImport("user32.dll")]
  static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  public static void Tap(byte vk, int count) {
    for (int i = 0; i < count; i++) {
      keybd_event(vk, 0, 0, UIntPtr.Zero);
      keybd_event(vk, 0, 2, UIntPtr.Zero);
      if (i + 1 < count) System.Threading.Thread.Sleep(60);
    }
  }
}
"@
[JarvisMedia]::Tap([byte][int]$env:JARVIS_SYS_VK, [int]$env:JARVIS_SYS_COUNT)
Write-Output '{"ok":true}'
`

const PS_SLEEP = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class JarvisPower {
  [DllImport("powrprof.dll", SetLastError = true)]
  public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);
}
"@
$hib = $env:JARVIS_SYS_HIBERNATE -eq '1'
[void][JarvisPower]::SetSuspendState($hib, $false, $false)
`

const PS_TELEMETRY = String.raw`
$ErrorActionPreference = 'Stop'
$metric = $env:JARVIS_SYS_METRIC
$limit = [Math]::Max(1, [Math]::Min(15, [int]$env:JARVIS_SYS_LIMIT))

function GetCpu {
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  $temps = @()
  try {
    $tz = Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction Stop
    foreach ($z in $tz) {
      if ($z.HighPrecisionTemperature -gt 0) { $temps += [int]$z.HighPrecisionTemperature }
      elseif ($z.Temperature -gt 0) { $temps += [int]$z.Temperature }
    }
  } catch {}
  @{
    name = $cpu.Name.Trim()
    loadPercent = $cpu.LoadPercentage
    cores = $cpu.NumberOfCores
    logicalProcessors = $cpu.NumberOfLogicalProcessors
    rawTemps = $temps
  }
}

function GetGpu {
  $nvidia = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($nvidia) {
    try {
      $line = (& nvidia-smi --query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
      if ($line) {
        $p = $line -split ',\s*'
        return @{
          name = $p[0]
          tempC = [double]$p[1]
          utilizationPercent = [double]$p[2]
          memoryUsedMb = [double]$p[3]
          memoryTotalMb = [double]$p[4]
          source = 'nvidia-smi'
        }
      }
    } catch {}
  }
  $vc = Get-CimInstance Win32_VideoController | Select-Object -First 1
  $util = $null
  try {
    $samples = (Get-Counter '\GPU Engine(*engtype_3D)\Utilization Percentage' -ErrorAction Stop).CounterSamples
    $sum = ($samples | Measure-Object -Property CookedValue -Sum).Sum
    $util = [Math]::Min(100, [Math]::Round($sum, 1))
  } catch {}
  @{
    name = if ($vc) { $vc.Name } else { 'Unknown GPU' }
    tempC = $null
    utilizationPercent = $util
    source = 'wmi'
  }
}

function GetRam {
  $os = Get-CimInstance Win32_OperatingSystem
  $totalGb = [Math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
  $freeGb = [Math]::Round($os.FreePhysicalMemory / 1MB, 2)
  $usedGb = [Math]::Round($totalGb - $freeGb, 2)
  $pct = if ($totalGb -gt 0) { [Math]::Round(($usedGb / $totalGb) * 100, 1) } else { 0 }
  @{ totalGb = $totalGb; usedGb = $usedGb; freeGb = $freeGb; usedPercent = $pct }
}

function GetTopRam($n) {
  $procs = Get-Process | Group-Object ProcessName | ForEach-Object {
    $mb = [Math]::Round((($_.Group | Measure-Object WorkingSet64 -Sum).Sum) / 1MB, 1)
    $topPid = ($_.Group | Sort-Object WorkingSet64 -Descending | Select-Object -First 1).Id
    [PSCustomObject]@{ name = $_.Name; mb = $mb; count = $_.Count; topPid = $topPid }
  } | Sort-Object mb -Descending | Select-Object -First $n
  @($procs)
}

function GetTopCpu($n) {
  $procs = Get-Process | Where-Object { $_.CPU -ne $null } | Group-Object ProcessName | ForEach-Object {
    $cpuSec = [Math]::Round((($_.Group | Measure-Object CPU -Sum).Sum), 1)
    $topPid = ($_.Group | Sort-Object CPU -Descending | Select-Object -First 1).Id
    [PSCustomObject]@{ name = $_.Name; cpuSeconds = $cpuSec; count = $_.Count; topPid = $topPid }
  } | Sort-Object cpuSeconds -Descending | Select-Object -First $n
  @($procs)
}

function GetBattery {
  $b = Get-CimInstance Win32_Battery | Select-Object -First 1
  if (-not $b) { return $null }
  @{
    EstimatedChargeRemaining = $b.EstimatedChargeRemaining
    BatteryStatus = $b.BatteryStatus
    EstimatedRunTime = $b.EstimatedRunTime
  }
}

function GetDisks {
  $disks = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {
    $totalGb = [Math]::Round($_.Size / 1GB, 1)
    $freeGb = [Math]::Round($_.FreeSpace / 1GB, 1)
    $usedPct = if ($_.Size -gt 0) { [Math]::Round((($_.Size - $_.FreeSpace) / $_.Size) * 100, 1) } else { 0 }
    [PSCustomObject]@{ drive = $_.DeviceID; label = $_.VolumeName; freeGb = $freeGb; totalGb = $totalGb; usedPercent = $usedPct }
  }
  @($disks)
}

function GetNetwork($n) {
  $up = Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | Select-Object -First 1
  $rxKbps = 0; $txKbps = 0; $adapterName = $null; $linkSpeed = $null
  if ($up) {
    $adapterName = $up.Name
    $linkSpeed = $up.LinkSpeed
    $s1 = Get-NetAdapterStatistics -Name $up.Name
    Start-Sleep -Milliseconds 400
    $s2 = Get-NetAdapterStatistics -Name $up.Name
    $rxKbps = [Math]::Round((($s2.ReceivedBytes - $s1.ReceivedBytes) / 0.4) / 1KB, 1)
    $txKbps = [Math]::Round((($s2.SentBytes - $s1.SentBytes) / 0.4) / 1KB, 1)
  }
  $conns = @()
  try {
    $byPid = Get-NetTCPConnection -State Established -ErrorAction Stop | Group-Object OwningProcess
    $procMap = @{}
    foreach ($g in $byPid) {
      $pidVal = [int]$g.Name
      if ($pidVal -le 4) { continue }
      $p = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
      $pname = if ($p) { $p.ProcessName } else { "pid-$pidVal" }
      if (-not $procMap.ContainsKey($pname)) { $procMap[$pname] = @{ name = $pname; connections = 0; topPid = $pidVal } }
      $procMap[$pname].connections += $g.Count
    }
    $conns = @($procMap.Values | Sort-Object { $_.connections } -Descending | Select-Object -First $n)
  } catch {}
  @{
    adapter = $adapterName
    linkSpeed = $linkSpeed
    downloadKBps = $rxKbps
    uploadKBps = $txKbps
    topActiveApps = $conns
  }
}

switch ($metric) {
  'summary' {
    @{ cpu = GetCpu; ram = GetRam; battery = GetBattery; disks = GetDisks } | ConvertTo-Json -Depth 5 -Compress
  }
  'cpu' { (GetCpu) | ConvertTo-Json -Depth 4 -Compress }
  'temps' { @{ cpu = GetCpu; gpu = GetGpu } | ConvertTo-Json -Depth 4 -Compress }
  'gpu' { (GetGpu) | ConvertTo-Json -Depth 4 -Compress }
  'ram' { @{ ram = GetRam; top = GetTopRam $limit } | ConvertTo-Json -Depth 4 -Compress }
  'top_ram' { @{ ram = GetRam; top = GetTopRam $limit } | ConvertTo-Json -Depth 4 -Compress }
  'top_cpu' { @{ cpu = GetCpu; top = GetTopCpu $limit } | ConvertTo-Json -Depth 4 -Compress }
  'battery' { @{ battery = GetBattery } | ConvertTo-Json -Depth 4 -Compress }
  'disk' { @{ disks = GetDisks } | ConvertTo-Json -Depth 4 -Compress }
  'network' { (GetNetwork $limit) | ConvertTo-Json -Depth 5 -Compress }
  'top_network' { (GetNetwork $limit) | ConvertTo-Json -Depth 5 -Compress }
}
`

const PS_KILL = String.raw`
$ErrorActionPreference = 'Stop'
$pidEnv = $env:JARVIS_SYS_PID
$nameEnv = $env:JARVIS_SYS_NAME
$force = $env:JARVIS_SYS_FORCE -eq '1'

if ($pidEnv) {
  $p = Get-Process -Id ([int]$pidEnv) -ErrorAction Stop
  $pname = $p.ProcessName
  Stop-Process -Id $p.Id -Force:$force -ErrorAction Stop
  @{ killed = @(@{ name = $pname; pid = $p.Id }) } | ConvertTo-Json -Depth 3 -Compress
} else {
  $clean = $nameEnv -replace '\.exe$',''
  $procs = @(Get-Process -Name $clean -ErrorAction Stop)
  $killed = @()
  foreach ($p in $procs) {
    Stop-Process -Id $p.Id -Force:$force -ErrorAction Stop
    $killed += @{ name = $p.ProcessName; pid = $p.Id }
  }
  @{ killed = $killed } | ConvertTo-Json -Depth 3 -Compress
}
`

// ---------------------------------------------------------------------------
// Shared toolkit (powers both Claude MCP server and Gemini function calling)
// ---------------------------------------------------------------------------

const FOCUS_LABELS = {
  0: 'Off',
  1: 'Priority Only (Do Not Disturb)',
  2: 'Alarms Only',
}

const MEDIA_VK = {
  play_pause: 0xb3,
  next: 0xb0,
  previous: 0xb1,
  stop: 0xb2,
}

export function createSystemToolkit() {
  let duckedFrom = null
  let pendingPowerTimer = null

  const selfPids = new Set([process.pid, process.ppid].filter(Boolean))

  const ok = (text) => ({ isError: false, text })
  const err = (text) => ({ isError: true, text })

  function clearLocalPowerTimer() {
    if (!pendingPowerTimer) return false
    clearTimeout(pendingPowerTimer.timer)
    const kind = pendingPowerTimer.kind
    pendingPowerTimer = null
    return kind
  }

  const specs = [
    {
      name: 'system_volume',
      requiresConfirmation: false,
      description:
        'Control Windows master audio volume: get current volume, set exact volume (0-100), ' +
        'change volume up or down, mute, unmute, toggle mute, or duck/unduck volume temporarily.',
      zodSchema: {
        action: z
          .enum(['get', 'set', 'change', 'mute', 'unmute', 'toggle_mute', 'duck', 'unduck'])
          .describe('Volume operation to perform.'),
        level: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe('Target volume percentage (0-100) for "set", or duck floor for "duck" (default 20).'),
        delta: z
          .number()
          .min(-100)
          .max(100)
          .optional()
          .describe('Relative change in percent (e.g. +10 or -15) for "change".'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['get', 'set', 'change', 'mute', 'unmute', 'toggle_mute', 'duck', 'unduck'],
            description: 'Volume operation to perform.',
          },
          level: {
            type: 'NUMBER',
            description: 'Target volume percentage (0-100) for "set", or duck floor for "duck" (default 20).',
          },
          delta: {
            type: 'NUMBER',
            description: 'Relative volume change (e.g. 10 or -15) for "change".',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = String(args?.action ?? 'get')
        try {
          if (action === 'get') {
            const r = await runPowerShellJson(PS_AUDIO, { JARVIS_SYS_OP: 'get' })
            return ok(`Volume is ${r.volume} percent${r.muted ? ' and muted' : ''}.`)
          }
          if (action === 'set') {
            const lvl = clampPercent(args?.level)
            if (lvl === null) return err('Specify a volume level between 0 and 100.')
            duckedFrom = null
            const r = await runPowerShellJson(PS_AUDIO, {
              JARVIS_SYS_OP: 'set',
              JARVIS_SYS_LEVEL: String(lvl),
            })
            return ok(`Volume set to ${r.volume} percent.`)
          }
          if (action === 'change') {
            const delta = Math.round(Number(args?.delta))
            if (!Number.isFinite(delta) || delta === 0) {
              return err('Specify a non-zero volume delta (for example 10 or -10).')
            }
            duckedFrom = null
            const r = await runPowerShellJson(PS_AUDIO, {
              JARVIS_SYS_OP: 'change',
              JARVIS_SYS_DELTA: String(delta),
            })
            return ok(`Volume is now ${r.volume} percent.`)
          }
          if (action === 'mute' || action === 'unmute' || action === 'toggle_mute') {
            const r = await runPowerShellJson(PS_AUDIO, { JARVIS_SYS_OP: action })
            return ok(r.muted ? 'Audio muted.' : `Audio unmuted at ${r.volume} percent.`)
          }
          if (action === 'duck') {
            const cur = await runPowerShellJson(PS_AUDIO, { JARVIS_SYS_OP: 'get' })
            const target = clampPercent(args?.level ?? 20) ?? 20
            if (duckedFrom === null) duckedFrom = cur.volume
            const next = Math.min(cur.volume, target)
            const r = await runPowerShellJson(PS_AUDIO, {
              JARVIS_SYS_OP: 'set',
              JARVIS_SYS_LEVEL: String(next),
            })
            return ok(`Ducked volume from ${duckedFrom} to ${r.volume} percent.`)
          }
          if (action === 'unduck') {
            if (duckedFrom === null) {
              return ok('Volume is not currently ducked.')
            }
            const restore = duckedFrom
            duckedFrom = null
            const r = await runPowerShellJson(PS_AUDIO, {
              JARVIS_SYS_OP: 'set',
              JARVIS_SYS_LEVEL: String(restore),
            })
            return ok(`Restored volume to ${r.volume} percent.`)
          }
          return err(`Unknown volume action "${action}".`)
        } catch (e) {
          return err(`Could not control volume: ${e.message}`)
        }
      },
    },

    {
      name: 'system_audio_device',
      requiresConfirmation: false,
      description:
        'List active Windows audio output devices or switch the default playback device ' +
        '(for example between headphones and speakers).',
      zodSchema: {
        action: z.enum(['list', 'switch']).describe('"list" or "switch".'),
        device: z
          .string()
          .optional()
          .describe('Device name to switch to (fuzzy match, e.g. "headphones", "speakers", "mustang").'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['list', 'switch'], description: '"list" or "switch".' },
          device: {
            type: 'STRING',
            description: 'Device name to switch to (fuzzy match, e.g. "headphones" or "speakers").',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        try {
          const raw = await runPowerShellJson(PS_AUDIO, { JARVIS_SYS_OP: 'list_devices' })
          const devices = Array.isArray(raw) ? raw : raw ? [raw] : []
          if (!devices.length) return err('No active audio output devices were found.')

          if (args?.action === 'list') {
            const summary = devices
              .map((d) => `${d.name}${d.isDefault ? ' (active)' : ''}`)
              .join(', ')
            return ok(`Audio output devices: ${summary}.`)
          }

          const query = String(args?.device ?? '').trim()
          if (!query) return err('Tell me which audio device to switch to.')
          const hits = matchNamedItem(devices, query)
          if (!hits.length) {
            return err(
              `No active audio device matched "${query}". Available: ${devices.map((d) => d.name).join(', ')}.`,
            )
          }
          if (hits.length > 1) {
            return ok(
              `Multiple audio devices match "${query}": ${hits.map((h) => h.name).join(', ')}. Ask which one to use.`,
            )
          }
          await runPowerShellJson(PS_AUDIO, {
            JARVIS_SYS_OP: 'set_device',
            JARVIS_SYS_ID: hits[0].id,
          })
          return ok(`Switched audio output to ${hits[0].name}.`)
        } catch (e) {
          return err(`Could not manage audio devices: ${e.message}`)
        }
      },
    },

    {
      name: 'system_display',
      requiresConfirmation: false,
      description:
        'Control screen brightness (0-100 or relative delta), Night Light (blue light filter), ' +
        'and Windows Dark Mode / Light Mode.',
      zodSchema: {
        action: z
          .enum([
            'get_brightness',
            'set_brightness',
            'change_brightness',
            'get_night_light',
            'set_night_light',
            'toggle_night_light',
            'get_dark_mode',
            'set_dark_mode',
            'toggle_dark_mode',
          ])
          .describe('Display action to perform.'),
        level: z.number().min(0).max(100).optional().describe('Brightness percentage (0-100).'),
        delta: z.number().min(-100).max(100).optional().describe('Relative brightness delta.'),
        enabled: z
          .boolean()
          .optional()
          .describe('true to turn Night Light or Dark Mode on, false to turn it off.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: [
              'get_brightness',
              'set_brightness',
              'change_brightness',
              'get_night_light',
              'set_night_light',
              'toggle_night_light',
              'get_dark_mode',
              'set_dark_mode',
              'toggle_dark_mode',
            ],
            description: 'Display action to perform.',
          },
          level: { type: 'NUMBER', description: 'Brightness percentage (0-100).' },
          delta: { type: 'NUMBER', description: 'Relative brightness change (e.g. 20 or -20).' },
          enabled: {
            type: 'BOOLEAN',
            description: 'true to turn Night Light or Dark Mode on, false to turn it off.',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = String(args?.action ?? '')
        try {
          if (action === 'get_brightness') {
            const r = await runPowerShellJson(PS_DISPLAY, { JARVIS_SYS_OP: 'get_brightness' })
            return ok(`Screen brightness is ${r.brightness} percent.`)
          }
          if (action === 'set_brightness') {
            const lvl = clampPercent(args?.level)
            if (lvl === null) return err('Specify a brightness level between 0 and 100.')
            const r = await runPowerShellJson(PS_DISPLAY, {
              JARVIS_SYS_OP: 'set_brightness',
              JARVIS_SYS_LEVEL: String(lvl),
            })
            return ok(`Brightness set to ${r.brightness} percent.`)
          }
          if (action === 'change_brightness') {
            const delta = Math.round(Number(args?.delta))
            if (!Number.isFinite(delta) || delta === 0) {
              return err('Specify a non-zero brightness delta.')
            }
            const r = await runPowerShellJson(PS_DISPLAY, {
              JARVIS_SYS_OP: 'change_brightness',
              JARVIS_SYS_DELTA: String(delta),
            })
            return ok(`Brightness is now ${r.brightness} percent.`)
          }
          if (action === 'get_dark_mode') {
            const r = await runPowerShellJson(PS_DISPLAY, { JARVIS_SYS_OP: 'get_dark_mode' })
            return ok(r.darkMode ? 'Dark mode is on.' : 'Light mode is on.')
          }
          if (action === 'set_dark_mode' || action === 'toggle_dark_mode') {
            let enable = Boolean(args?.enabled)
            if (action === 'toggle_dark_mode') {
              const cur = await runPowerShellJson(PS_DISPLAY, { JARVIS_SYS_OP: 'get_dark_mode' })
              enable = !cur.darkMode
            }
            const r = await runPowerShellJson(PS_DISPLAY, {
              JARVIS_SYS_OP: 'set_dark_mode',
              JARVIS_SYS_ENABLED: enable ? '1' : '0',
            })
            return ok(r.darkMode ? 'Switched to dark mode.' : 'Switched to light mode.')
          }
          if (
            action === 'get_night_light' ||
            action === 'set_night_light' ||
            action === 'toggle_night_light'
          ) {
            const raw = await runPowerShellJson(PS_DISPLAY, {
              JARVIS_SYS_OP: 'get_night_light_raw',
            })
            const bytes = Buffer.from(raw.data, 'base64')
            const currentlyOn = isNightLightEnabled(bytes)
            if (action === 'get_night_light') {
              return ok(currentlyOn ? 'Night Light is on.' : 'Night Light is off.')
            }
            const enable = action === 'toggle_night_light' ? !currentlyOn : Boolean(args?.enabled)
            const nextBytes = setNightLightBytes(bytes, enable)
            await runPowerShellJson(PS_DISPLAY, {
              JARVIS_SYS_OP: 'set_night_light_raw',
              JARVIS_SYS_DATA: Buffer.from(nextBytes).toString('base64'),
            })
            return ok(enable ? 'Night Light turned on.' : 'Night Light turned off.')
          }
          return err(`Unknown display action "${action}".`)
        } catch (e) {
          return err(`Could not adjust display setting: ${e.message}`)
        }
      },
    },

    {
      name: 'system_connectivity',
      requiresConfirmation: false,
      description:
        'Check or toggle Wi-Fi, Bluetooth, Airplane Mode (all wireless radios), ' +
        'and Windows Focus Assist / Do Not Disturb.',
      zodSchema: {
        action: z
          .enum([
            'status',
            'wifi_on',
            'wifi_off',
            'wifi_toggle',
            'bluetooth_on',
            'bluetooth_off',
            'bluetooth_toggle',
            'airplane_on',
            'airplane_off',
            'airplane_toggle',
            'dnd_on',
            'dnd_off',
            'dnd_alarms',
            'dnd_toggle',
          ])
          .describe('Connectivity or Focus Assist action.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: [
              'status',
              'wifi_on',
              'wifi_off',
              'wifi_toggle',
              'bluetooth_on',
              'bluetooth_off',
              'bluetooth_toggle',
              'airplane_on',
              'airplane_off',
              'airplane_toggle',
              'dnd_on',
              'dnd_off',
              'dnd_alarms',
              'dnd_toggle',
            ],
            description: 'Connectivity or Focus Assist action.',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = String(args?.action ?? 'status')
        try {
          if (action === 'status') {
            const s = await runPowerShellJson(PS_CONNECTIVITY, { JARVIS_SYS_OP: 'status' })
            const wifiText =
              s.wifi === 'On' && s.ssid ? `Wi-Fi is on (${s.ssid})` : `Wi-Fi is ${s.wifi}`
            const btText = `Bluetooth is ${s.bluetooth}`
            const dndText = `Do Not Disturb is ${FOCUS_LABELS[s.focusAssist] ?? 'unknown'}`
            return ok(`${wifiText}. ${btText}. ${dndText}.`)
          }
          if (action === 'wifi_on' || action === 'wifi_off' || action === 'wifi_toggle') {
            let enable = action === 'wifi_on'
            if (action === 'wifi_toggle') {
              const s = await runPowerShellJson(PS_CONNECTIVITY, { JARVIS_SYS_OP: 'status' })
              enable = s.wifi !== 'On'
            }
            await runPowerShellJson(PS_CONNECTIVITY, {
              JARVIS_SYS_OP: 'wifi_set',
              JARVIS_SYS_ENABLED: enable ? '1' : '0',
            })
            return ok(enable ? 'Wi-Fi turned on.' : 'Wi-Fi turned off.')
          }
          if (
            action === 'bluetooth_on' ||
            action === 'bluetooth_off' ||
            action === 'bluetooth_toggle'
          ) {
            let enable = action === 'bluetooth_on'
            if (action === 'bluetooth_toggle') {
              const s = await runPowerShellJson(PS_CONNECTIVITY, { JARVIS_SYS_OP: 'status' })
              enable = s.bluetooth !== 'On'
            }
            await runPowerShellJson(PS_CONNECTIVITY, {
              JARVIS_SYS_OP: 'bluetooth_set',
              JARVIS_SYS_ENABLED: enable ? '1' : '0',
            })
            return ok(enable ? 'Bluetooth turned on.' : 'Bluetooth turned off.')
          }
          if (
            action === 'airplane_on' ||
            action === 'airplane_off' ||
            action === 'airplane_toggle'
          ) {
            let enable = action === 'airplane_on'
            if (action === 'airplane_toggle') {
              const s = await runPowerShellJson(PS_CONNECTIVITY, { JARVIS_SYS_OP: 'status' })
              enable = s.wifi === 'On' || s.bluetooth === 'On'
            }
            await runPowerShellJson(PS_CONNECTIVITY, {
              JARVIS_SYS_OP: 'airplane_set',
              JARVIS_SYS_ENABLED: enable ? '1' : '0',
            })
            return ok(
              enable
                ? 'Airplane mode on — wireless radios turned off.'
                : 'Airplane mode off — wireless radios turned back on.',
            )
          }
          if (
            action === 'dnd_on' ||
            action === 'dnd_off' ||
            action === 'dnd_alarms' ||
            action === 'dnd_toggle'
          ) {
            let mode = action === 'dnd_on' ? 1 : action === 'dnd_alarms' ? 2 : 0
            if (action === 'dnd_toggle') {
              const s = await runPowerShellJson(PS_CONNECTIVITY, { JARVIS_SYS_OP: 'status' })
              mode = s.focusAssist === 0 ? 1 : 0
            }
            const r = await runPowerShellJson(PS_CONNECTIVITY, {
              JARVIS_SYS_OP: 'dnd_set',
              JARVIS_SYS_MODE: String(mode),
            })
            return ok(`Focus Assist set to ${FOCUS_LABELS[r.focusAssist] ?? mode}.`)
          }
          return err(`Unknown connectivity action "${action}".`)
        } catch (e) {
          return err(`Could not update connectivity setting: ${e.message}`)
        }
      },
    },

    {
      name: 'system_bluetooth_device',
      requiresConfirmation: false,
      description:
        'List paired Bluetooth devices (with connected status) or connect/disconnect specific earbuds or headphones by name.',
      zodSchema: {
        action: z.enum(['list', 'connect', 'disconnect']).describe('"list", "connect", or "disconnect".'),
        device: z
          .string()
          .optional()
          .describe('Bluetooth device name (fuzzy match, e.g. "mustang buds", "elver").'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['list', 'connect', 'disconnect'],
            description: '"list", "connect", or "disconnect".',
          },
          device: {
            type: 'STRING',
            description: 'Bluetooth device name (fuzzy match, e.g. "mustang buds").',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        try {
          const raw = await runPowerShellJson(PS_BLUETOOTH_DEVICES, { JARVIS_SYS_OP: 'list' })
          const devices = Array.isArray(raw) ? raw : raw ? [raw] : []
          if (!devices.length) return ok('No paired Bluetooth devices found.')

          if (args?.action === 'list') {
            const summary = devices
              .map((d) => `${d.name} (${d.connected ? 'connected' : 'disconnected'})`)
              .join(', ')
            return ok(`Paired Bluetooth devices: ${summary}.`)
          }

          const query = String(args?.device ?? '').trim()
          if (!query) return err('Name the Bluetooth device to connect or disconnect.')
          const hits = matchNamedItem(devices, query)
          if (!hits.length) {
            return err(
              `No paired Bluetooth device matched "${query}". Paired devices: ${devices.map((d) => d.name).join(', ')}.`,
            )
          }
          if (hits.length > 1) {
            return ok(
              `Multiple Bluetooth devices match "${query}": ${hits.map((h) => h.name).join(', ')}. Ask which one.`,
            )
          }
          const target = hits[0]
          const res = await runPowerShellJson(PS_BLUETOOTH_DEVICES, {
            JARVIS_SYS_OP: args.action,
            JARVIS_SYS_ADDR: target.address,
          })
          if (!res?.ok) {
            return err(res?.error || `Could not ${args.action} ${target.name}.`)
          }
          return ok(
            args.action === 'connect'
              ? `Connected to ${target.name}.`
              : `Disconnected ${target.name}.`,
          )
        } catch (e) {
          return err(`Bluetooth device control failed: ${e.message}`)
        }
      },
    },

    {
      name: 'system_media',
      requiresConfirmation: false,
      description:
        'Send universal Windows media keys (play/pause, next track, previous track, stop). ' +
        'Works across Spotify, YouTube, Chrome, VLC, and any media player without an API.',
      zodSchema: {
        action: z.enum(['play_pause', 'next', 'previous', 'stop']).describe('Media key to send.'),
        repeat: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('How many times to press (1-5, default 1).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['play_pause', 'next', 'previous', 'stop'],
            description: 'Media key to send.',
          },
          repeat: { type: 'INTEGER', description: 'Number of presses (1-5, default 1).' },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = String(args?.action ?? 'play_pause')
        const vk = MEDIA_VK[action]
        if (!vk) return err(`Unknown media key "${action}".`)
        const count = Math.max(1, Math.min(5, Math.round(Number(args?.repeat ?? 1)) || 1))
        try {
          await runPowerShell(PS_MEDIA, {
            JARVIS_SYS_VK: String(vk),
            JARVIS_SYS_COUNT: String(count),
          })
          const labels = {
            play_pause: 'Toggled play/pause.',
            next: count > 1 ? `Skipped forward ${count} tracks.` : 'Skipped to the next track.',
            previous:
              count > 1 ? `Went back ${count} tracks.` : 'Went back to the previous track.',
            stop: 'Stopped media playback.',
          }
          return ok(labels[action])
        } catch (e) {
          return err(`Could not send media key: ${e.message}`)
        }
      },
    },

    {
      name: 'system_telemetry',
      requiresConfirmation: false,
      description:
        'Read live Windows hardware telemetry: CPU/GPU usage and temperatures, RAM usage and top ' +
        'memory/CPU/network hogs, battery percentage and time left, or disk space.',
      zodSchema: {
        metric: z
          .enum([
            'summary',
            'cpu',
            'gpu',
            'temps',
            'ram',
            'top_ram',
            'top_cpu',
            'battery',
            'disk',
            'network',
            'top_network',
          ])
          .describe('Which telemetry readout to fetch.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .describe('How many top processes to return (default 5).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          metric: {
            type: 'STRING',
            enum: [
              'summary',
              'cpu',
              'gpu',
              'temps',
              'ram',
              'top_ram',
              'top_cpu',
              'battery',
              'disk',
              'network',
              'top_network',
            ],
            description: 'Which telemetry readout to fetch.',
          },
          limit: { type: 'INTEGER', description: 'How many top processes to return (default 5).' },
        },
        required: ['metric'],
      },
      async execute(args) {
        const metric = String(args?.metric ?? 'summary')
        const limit = Math.max(1, Math.min(15, Math.round(Number(args?.limit ?? 5)) || 5))
        try {
          const d = await runPowerShellJson(
            PS_TELEMETRY,
            { JARVIS_SYS_METRIC: metric, JARVIS_SYS_LIMIT: String(limit) },
            20_000,
          )
          const formatTemps = (rawTemps) => {
            const vals = (Array.isArray(rawTemps) ? rawTemps : [])
              .map(kelvinTenthsToCelsius)
              .filter((v) => v !== null)
            if (!vals.length) return null
            return Math.max(...vals)
          }

          if (metric === 'summary') {
            const parts = []
            const cpuTemp = formatTemps(d.cpu?.rawTemps)
            parts.push(
              `CPU ${d.cpu?.loadPercent ?? '?'}%${cpuTemp !== null ? ` (${cpuTemp}°C)` : ''}`,
            )
            if (d.ram) {
              parts.push(`RAM ${d.ram.usedGb}/${d.ram.totalGb} GB (${d.ram.usedPercent}%)`)
            }
            const bat = parseBatteryInfo(d.battery)
            if (bat) {
              parts.push(
                `Battery ${bat.percent}% (${bat.status}${bat.remainingText ? `, ${bat.remainingText} left` : ''})`,
              )
            }
            const mainDisk = Array.isArray(d.disks) ? d.disks[0] : null
            if (mainDisk) {
              parts.push(`${mainDisk.drive} ${mainDisk.freeGb} GB free of ${mainDisk.totalGb} GB`)
            }
            return ok(parts.join('. ') + '.')
          }

          if (metric === 'cpu') {
            const temp = formatTemps(d?.rawTemps)
            return ok(
              `CPU (${d.name}): ${d.loadPercent ?? '?'}% load across ${d.cores} cores` +
                (temp !== null ? `, temperature ${temp}°C.` : '.'),
            )
          }

          if (metric === 'gpu') {
            const bits = [`GPU: ${d.name}`]
            if (d.utilizationPercent != null) bits.push(`${d.utilizationPercent}% utilization`)
            if (d.tempC != null) bits.push(`${d.tempC}°C`)
            if (d.memoryUsedMb != null && d.memoryTotalMb != null) {
              bits.push(`${Math.round(d.memoryUsedMb)}/${Math.round(d.memoryTotalMb)} MB VRAM`)
            }
            return ok(bits.join(', ') + '.')
          }

          if (metric === 'temps') {
            const cpuTemp = formatTemps(d.cpu?.rawTemps)
            const gpuTemp = d.gpu?.tempC
            const bits = []
            bits.push(cpuTemp !== null ? `CPU thermal zone is ${cpuTemp}°C` : 'CPU temperature unavailable')
            if (gpuTemp != null) bits.push(`GPU (${d.gpu.name}) is ${gpuTemp}°C`)
            else if (d.gpu?.name) bits.push(`GPU (${d.gpu.name}) does not expose a separate temperature sensor`)
            return ok(bits.join('. ') + '.')
          }

          if (metric === 'ram' || metric === 'top_ram') {
            const top = (Array.isArray(d.top) ? d.top : [])
              .map((p) => `${p.name}: ${p.mb >= 1024 ? `${(p.mb / 1024).toFixed(2)} GB` : `${Math.round(p.mb)} MB`} (PID ${p.topPid})`)
              .join(', ')
            return ok(
              `RAM: ${d.ram.usedGb} of ${d.ram.totalGb} GB used (${d.ram.usedPercent}%). Top memory hogs: ${top}.`,
            )
          }

          if (metric === 'top_cpu') {
            const top = (Array.isArray(d.top) ? d.top : [])
              .map((p) => `${p.name}: ${p.cpuSeconds}s CPU (PID ${p.topPid})`)
              .join(', ')
            return ok(`CPU load is ${d.cpu?.loadPercent ?? '?'}%. Top CPU processes: ${top}.`)
          }

          if (metric === 'battery') {
            const bat = parseBatteryInfo(d?.battery)
            if (!bat) return ok('No battery detected (desktop PC or sensor unavailable).')
            return ok(
              `Battery is at ${bat.percent}%, ${bat.status}` +
                (bat.remainingText ? `, about ${bat.remainingText} remaining.` : '.'),
            )
          }

          if (metric === 'disk') {
            const disks = Array.isArray(d?.disks) ? d.disks : []
            if (!disks.length) return ok('No local disks found.')
            const text = disks
              .map((dk) => `${dk.drive} ${dk.freeGb} GB free of ${dk.totalGb} GB (${dk.usedPercent}% used)`)
              .join('; ')
            return ok(`Disk space: ${text}.`)
          }

          if (metric === 'network' || metric === 'top_network') {
            const apps = (Array.isArray(d.topActiveApps) ? d.topActiveApps : [])
              .map((a) => `${a.name} (${a.connections} active connections, PID ${a.topPid})`)
              .join(', ')
            const rate = d.adapter
              ? `${d.adapter}: downloading ${d.downloadKBps} KB/s, uploading ${d.uploadKBps} KB/s`
              : 'No active network adapter'
            return ok(`${rate}. ${apps ? `Most active apps: ${apps}.` : 'No active established app connections.'}`)
          }

          return err(`Unknown telemetry metric "${metric}".`)
        } catch (e) {
          return err(`Could not read system telemetry: ${e.message}`)
        }
      },
    },

    {
      name: 'system_session',
      requiresConfirmation: false,
      description:
        'Non-destructive session controls: lock the PC immediately or cancel a scheduled shutdown, restart, or sleep timer.',
      zodSchema: {
        action: z
          .enum(['lock', 'cancel_shutdown'])
          .describe('"lock" to lock Windows immediately, "cancel_shutdown" to cancel a pending timer.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['lock', 'cancel_shutdown'],
            description: '"lock" to lock Windows, "cancel_shutdown" to abort a scheduled power timer.',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = String(args?.action ?? '')
        if (process.platform !== 'win32') {
          return err('Windows session controls are only available on Windows.')
        }
        if (action === 'lock') {
          spawn('rundll32.exe', ['user32.dll,LockWorkStation'], {
            detached: true,
            stdio: 'ignore',
          }).unref()
          return ok('Locked the PC.')
        }
        if (action === 'cancel_shutdown') {
          const cancelledLocal = clearLocalPowerTimer()
          const nativeOk = await new Promise((resolve) => {
            execFile('shutdown.exe', ['/a'], { windowsHide: true, timeout: 5000 }, (e) =>
              resolve(!e),
            )
          })
          if (cancelledLocal || nativeOk) {
            return ok('Cancelled the scheduled power action.')
          }
          return ok('There was no scheduled shutdown or sleep timer running.')
        }
        return err(`Unknown session action "${action}".`)
      },
    },

    {
      name: 'system_power',
      requiresConfirmation: true,
      description:
        'Disruptive Windows power actions: sleep, hibernate, restart, or shut down — immediately or after a delay in minutes (e.g. "shut down in 30 minutes"). Always requires user confirmation.',
      zodSchema: {
        action: z
          .enum(['sleep', 'hibernate', 'restart', 'shutdown'])
          .describe('Power action to perform.'),
        delay_minutes: z
          .number()
          .min(0)
          .max(1440)
          .optional()
          .describe('Optional delay in minutes (0 = right now, up to 1440 = 24 hours).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['sleep', 'hibernate', 'restart', 'shutdown'],
            description: 'Power action to perform.',
          },
          delay_minutes: {
            type: 'NUMBER',
            description: 'Optional delay in minutes (0 = right now, up to 1440).',
          },
        },
        required: ['action'],
      },
      async execute(args) {
        if (process.platform !== 'win32') {
          return err('Windows power controls are only available on Windows.')
        }
        const action = String(args?.action ?? '')
        const delayMinutes = Math.max(0, Math.min(1440, Number(args?.delay_minutes ?? 0) || 0))
        const delaySec = Math.round(delayMinutes * 60)

        try {
          if (action === 'shutdown' || action === 'restart') {
            clearLocalPowerTimer()
            const flag = action === 'shutdown' ? '/s' : '/r'
            // 5-second grace period for immediate actions so TTS finishes speaking.
            const t = delaySec > 0 ? delaySec : 5
            await new Promise((resolve, reject) => {
              execFile(
                'shutdown.exe',
                [flag, '/t', String(t)],
                { windowsHide: true, timeout: 5000 },
                (e, _out, stderr) => {
                  if (e) reject(new Error(String(stderr || e.message).trim()))
                  else resolve()
                },
              )
            })
            if (delayMinutes > 0) {
              return ok(
                `Scheduled ${action} in ${formatDurationMinutes(delayMinutes) ?? `${delayMinutes} minutes`}. Say cancel shutdown anytime to stop it.`,
              )
            }
            return ok(action === 'shutdown' ? 'Shutting down now.' : 'Restarting now.')
          }

          if (action === 'sleep' || action === 'hibernate') {
            const runSuspend = () => {
              pendingPowerTimer = null
              if (action === 'hibernate') {
                spawn('shutdown.exe', ['/h'], { detached: true, stdio: 'ignore' }).unref()
              } else {
                void runPowerShell(PS_SLEEP, { JARVIS_SYS_HIBERNATE: '0' }, 10_000).catch(() => {})
              }
            }
            clearLocalPowerTimer()
            if (delaySec > 0) {
              pendingPowerTimer = {
                kind: action,
                timer: setTimeout(runSuspend, delaySec * 1000),
              }
              return ok(
                `Scheduled ${action} in ${formatDurationMinutes(delayMinutes) ?? `${delayMinutes} minutes`}. Say cancel shutdown anytime to abort.`,
              )
            }
            // Brief 1.5s delay so spoken confirmation finishes cleanly before suspend.
            setTimeout(runSuspend, 1500)
            return ok(action === 'sleep' ? 'Putting the PC to sleep.' : 'Hibernating the PC.')
          }

          return err(`Unknown power action "${action}".`)
        } catch (e) {
          return err(`Could not execute power action: ${e.message}`)
        }
      },
    },

    {
      name: 'system_kill_process',
      requiresConfirmation: true,
      description:
        'Terminate a hung or resource-hogging application by PID or process name. ' +
        'Refuses critical Windows system processes and always requires user confirmation.',
      zodSchema: {
        pid: z.number().int().positive().optional().describe('Process ID (PID) to terminate.'),
        name: z
          .string()
          .optional()
          .describe('Process name to terminate (e.g. "notepad", "chrome").'),
        force: z.boolean().optional().describe('Force-close the process (default true).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          pid: { type: 'INTEGER', description: 'Process ID (PID) to terminate.' },
          name: { type: 'STRING', description: 'Process name to terminate (e.g. "notepad").' },
          force: { type: 'BOOLEAN', description: 'Force-close the process (default true).' },
        },
      },
      async execute(args) {
        const pid = args?.pid != null ? Math.round(Number(args.pid)) : null
        const name = typeof args?.name === 'string' ? args.name.trim() : ''
        const force = args?.force !== false

        if (!pid && !name) {
          return err('Provide either a process name or a PID to terminate.')
        }
        if (isProtectedProcess(name, pid, selfPids)) {
          return err('Refused: that is a protected Windows or assistant process.')
        }
        try {
          const r = await runPowerShellJson(PS_KILL, {
            JARVIS_SYS_PID: pid ? String(pid) : '',
            JARVIS_SYS_NAME: pid ? '' : name,
            JARVIS_SYS_FORCE: force ? '1' : '0',
          })
          const killed = Array.isArray(r?.killed) ? r.killed : []
          if (!killed.length) return err('No matching process was terminated.')
          return ok(
            killed.length === 1
              ? `Closed ${killed[0].name} (PID ${killed[0].pid}).`
              : `Closed ${killed.length} ${killed[0].name} processes.`,
          )
        } catch (e) {
          return err(`Could not close process: ${e.message}`)
        }
      },
    },
  ]

  const byName = new Map(specs.map((s) => [s.name, s]))

  return {
    specs,
    byName,
    geminiDeclarations() {
      return specs.map((s) => ({
        name: s.name,
        description: s.description,
        parameters: s.jsonSchema,
      }))
    },
    async call(name, args) {
      const spec = byName.get(name)
      if (!spec) return err(`Unknown system tool "${name}".`)
      return spec.execute(args ?? {})
    },
  }
}

/** Claude Agent SDK in-process MCP server (`mcp__jarvis_system__*`). */
export function systemServer() {
  const toolkit = createSystemToolkit()
  return createSdkMcpServer({
    name: 'jarvis_system',
    version: '1.0.0',
    instructions:
      'Core Windows system controls: volume, audio devices, brightness, Night Light, ' +
      'Dark Mode, Wi-Fi, Bluetooth, Airplane Mode, Do Not Disturb, media keys, ' +
      'hardware telemetry, session lock, and confirmation-gated power/process actions.',
    alwaysLoad: true,
    tools: toolkit.specs.map((spec) =>
      tool(spec.name, spec.description, spec.zodSchema, async (args) => {
        const res = await spec.execute(args)
        return {
          isError: res.isError,
          content: [{ type: 'text', text: res.text }],
        }
      }),
    ),
  })
}
