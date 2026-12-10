import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SYSTEM_READ_TOOLS,
  SYSTEM_WRITE_TOOLS,
  clampPercent,
  createSystemToolkit,
  formatDurationMinutes,
  isNightLightEnabled,
  isProtectedProcess,
  kelvinTenthsToCelsius,
  matchNamedItem,
  parseBatteryInfo,
  setNightLightBytes,
} from '../bridge/system.mjs'

test('clampPercent bounds and rounds cleanly', () => {
  assert.equal(clampPercent(42.6), 43)
  assert.equal(clampPercent(-5), 0)
  assert.equal(clampPercent(150), 100)
  assert.equal(clampPercent('75'), 75)
  assert.equal(clampPercent('nope'), null)
  assert.equal(clampPercent(NaN), null)
})

test('kelvinTenthsToCelsius handles both tenths of Kelvin and whole Kelvin', () => {
  assert.equal(kelvinTenthsToCelsius(3342), 61.1)
  assert.equal(kelvinTenthsToCelsius(334), 60.9)
  assert.equal(kelvinTenthsToCelsius(0), null)
  assert.equal(kelvinTenthsToCelsius(-10), null)
  assert.equal(kelvinTenthsToCelsius(99999), null)
})

test('formatDurationMinutes formats human-readable durations', () => {
  assert.equal(formatDurationMinutes(1), '1 minute')
  assert.equal(formatDurationMinutes(45), '45 minutes')
  assert.equal(formatDurationMinutes(60), '1 hour')
  assert.equal(formatDurationMinutes(120), '2 hours')
  assert.equal(formatDurationMinutes(135), '2 hours 15 minutes')
  assert.equal(formatDurationMinutes(0), null)
})

test('parseBatteryInfo filters Windows sentinel EstimatedRunTime when plugged in', () => {
  const plugged = parseBatteryInfo({
    EstimatedChargeRemaining: 31,
    BatteryStatus: 2,
    EstimatedRunTime: 71582788,
  })
  assert.equal(plugged.percent, 31)
  assert.equal(plugged.charging, true)
  assert.equal(plugged.status, 'plugged in')
  assert.equal(plugged.remainingMinutes, null)
  assert.equal(plugged.remainingText, null)

  const discharging = parseBatteryInfo({
    EstimatedChargeRemaining: 64,
    BatteryStatus: 1,
    EstimatedRunTime: 185,
  })
  assert.equal(discharging.percent, 64)
  assert.equal(discharging.charging, false)
  assert.equal(discharging.status, 'on battery')
  assert.equal(discharging.remainingMinutes, 185)
  assert.equal(discharging.remainingText, '3 hours 5 minutes')
})

test('matchNamedItem ranks audio and Bluetooth devices naturally', () => {
  const devices = [
    { id: '1', name: 'Speakers (Realtek High Definition Audio)' },
    { id: '2', name: 'Headphones (MUSTANG BUDS)' },
    { id: '3', name: 'Elver Buds X' },
  ]

  assert.deepEqual(
    matchNamedItem(devices, 'speakers').map((d) => d.id),
    ['1'],
  )
  assert.deepEqual(
    matchNamedItem(devices, 'my headphones').map((d) => d.id),
    ['2'],
  )
  assert.deepEqual(
    matchNamedItem(devices, 'elver').map((d) => d.id),
    ['3'],
  )
  assert.equal(matchNamedItem(devices, 'buds').length, 2)
  assert.deepEqual(matchNamedItem(devices, 'airpods'), [])
})

test('isProtectedProcess guards critical Windows and self processes', () => {
  const selfPids = new Set([process.pid])
  assert.equal(isProtectedProcess('csrss', null, selfPids), true)
  assert.equal(isProtectedProcess('Explorer.EXE', null, selfPids), true)
  assert.equal(isProtectedProcess('svchost', null, selfPids), true)
  assert.equal(isProtectedProcess('notepad', process.pid, selfPids), true)
  assert.equal(isProtectedProcess('notepad', 999999, selfPids), false)
  assert.equal(isProtectedProcess('chrome', 999999, selfPids), false)
})

test('Night Light binary CloudStore state toggles OFF -> ON -> OFF cleanly', () => {
  // Real Windows 11 Build 26300 OFF state (41 bytes, byte 18 = 0x13).
  const offSample = Uint8Array.from([
    0x43, 0x42, 0x01, 0x00, 0x0a, 0x02, 0x01, 0x00, 0x2a, 0x06,
    0xf9, 0xfb, 0xcf, 0xd8, 0x06, 0x2a, 0x2b, 0x0e, 0x13, 0x43,
    0x42, 0x01, 0x00, 0xd0, 0x0a, 0x02, 0xc6, 0x14, 0x95, 0xfe,
    0xeb, 0x8a, 0x8e, 0x96, 0xe1, 0xee, 0x01, 0x00, 0x00, 0x00,
    0x00,
  ])
  assert.equal(isNightLightEnabled(offSample), false)

  const turnedOn = setNightLightBytes(offSample, true)
  assert.equal(turnedOn.length, 43)
  assert.equal(turnedOn[18], 0x15)
  assert.equal(turnedOn[23], 0x10)
  assert.equal(turnedOn[24], 0x00)
  assert.equal(turnedOn[25], 0xd0)
  assert.equal(isNightLightEnabled(turnedOn), true)
  assert.notEqual(turnedOn[10], offSample[10]) // timestamp bumped

  const turnedOff = setNightLightBytes(turnedOn, false)
  assert.equal(turnedOff.length, 41)
  assert.equal(turnedOff[18], 0x13)
  assert.equal(turnedOff[23], 0xd0)
  assert.equal(isNightLightEnabled(turnedOff), false)
})

test('createSystemToolkit exposes expected tools, confirmation flags, and refuses protected kills', async () => {
  const tk = createSystemToolkit()
  const names = tk.specs.map((s) => s.name)
  for (const name of SYSTEM_READ_TOOLS) {
    assert.ok(names.includes(name), `missing read tool ${name}`)
    assert.equal(tk.byName.get(name).requiresConfirmation, false)
  }
  for (const name of SYSTEM_WRITE_TOOLS) {
    assert.ok(names.includes(name), `missing write tool ${name}`)
    assert.equal(tk.byName.get(name).requiresConfirmation, true)
  }

  const decls = tk.geminiDeclarations()
  assert.equal(decls.length, tk.specs.length)

  const protectedRes = await tk.call('system_kill_process', { name: 'explorer' })
  assert.equal(protectedRes.isError, true)
  assert.match(protectedRes.text, /protected/i)

  const selfRes = await tk.call('system_kill_process', { pid: process.pid })
  assert.equal(selfRes.isError, true)
  assert.match(selfRes.text, /protected/i)
})

test('live Windows read-only system probes succeed without errors', { skip: process.platform !== 'win32' }, async () => {
  const tk = createSystemToolkit()

  const vol = await tk.call('system_volume', { action: 'get' })
  assert.equal(vol.isError, false, vol.text)
  assert.match(vol.text, /Volume is \d+ percent/)

  const devs = await tk.call('system_audio_device', { action: 'list' })
  assert.equal(devs.isError, false, devs.text)
  assert.match(devs.text, /Audio output devices:/)

  const bright = await tk.call('system_display', { action: 'get_brightness' })
  assert.equal(bright.isError, false, bright.text)
  assert.match(bright.text, /Screen brightness is \d+ percent/)

  const dark = await tk.call('system_display', { action: 'get_dark_mode' })
  assert.equal(dark.isError, false, dark.text)
  assert.match(dark.text, /(Dark|Light) mode is on/)

  const nl = await tk.call('system_display', { action: 'get_night_light' })
  assert.equal(nl.isError, false, nl.text)
  assert.match(nl.text, /Night Light is (on|off)/)

  const conn = await tk.call('system_connectivity', { action: 'status' })
  assert.equal(conn.isError, false, conn.text)
  assert.match(conn.text, /Wi-Fi is/)
  assert.match(conn.text, /Bluetooth is/)
  assert.match(conn.text, /Do Not Disturb is/)

  const bt = await tk.call('system_bluetooth_device', { action: 'list' })
  assert.equal(bt.isError, false, bt.text)

  const summary = await tk.call('system_telemetry', { metric: 'summary' })
  assert.equal(summary.isError, false, summary.text)
  assert.match(summary.text, /CPU /)
  assert.match(summary.text, /RAM /)

  const net = await tk.call('system_telemetry', { metric: 'network', limit: 3 })
  assert.equal(net.isError, false, net.text)
})
