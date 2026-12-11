/**
 * JARVIS as a desktop app.
 *
 * The face is a web page, which is why the repo asks you to keep a tab open.
 * That tab is a bad place for an always-on assistant: Chromium throttles
 * timers and media in tabs you are not looking at, which is exactly why
 * `src/lib/vad.ts` is wrapped in a heartbeat that restarts speech recognition
 * when the browser starves it. An Electron window can simply turn that off
 * (`backgroundThrottling: false`), so a window you never see keeps listening
 * at full speed — better than the background tab, not merely equivalent.
 *
 * Three jobs live here:
 *
 *   1. Run the brain. The bridge is a plain Node process; this spawns it and
 *      takes it down again, so "JARVIS is running" is one thing, not two.
 *   2. Serve the face. NOT from file:// — see the note on the static server
 *      below, which is the whole reason this file exists rather than a
 *      three-line loadFile().
 *   3. Be a tray app. Hidden at login, summoned by the wake word or a key.
 */
import { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, shell, nativeImage } from 'electron'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, extname, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSavedSettings } from '../bridge/env.mjs'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const DIST = join(ROOT, 'dist')

/**
 * The port range is not a preference, it is the bridge's allowlist.
 *
 * `originAllowed()` in bridge/server.mjs accepts localhost:5173-5199 and
 * 4173-4199 and refuses everything else, and a request with NO origin — which
 * is what a file:// page sends — is refused unless JARVIS_ALLOW_NO_ORIGIN=1.
 * That flag is the one the repo warns is "also what local malware looks like".
 *
 * So the app serves its own built files over HTTP inside the allowed range and
 * loads an http:// URL. The origin is then ordinary and nothing is relaxed.
 * Loading dist/ straight off disk would have cost a security flag.
 */
const PORT_RANGE = { from: 5173, to: 5199 }

/**
 * The ignition click exists to satisfy two browser rules: audio cannot start
 * without a user gesture, and the microphone needs a prompt. A hidden window
 * has nobody to click it. The permission is granted below, and this lifts the
 * gesture requirement — so the page can power itself up (see src/App.tsx) and
 * actually be listening while it is out of sight.
 */
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.bin': 'application/octet-stream',
}

let tray = null
let win = null
let termWin = null
let bridge = null
let bridgePort = 8787
let bridgeRestarts = 0
let bridgeRestartTimer = null
let bridgeStartedAt = 0
let origin = null
let quitting = false
let restartingBridge = false

/** Serve dist/ on the first free port the bridge will accept. */
function serveFace() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    let rel = decodeURIComponent(url.pathname)
    if (rel.endsWith('/')) rel += 'index.html'
    // Normalise before joining so ../.. cannot climb out of dist/.
    const file = join(DIST, normalize(rel).replace(/^([/\\])+/, ''))
    const target =
      (file === DIST || file.startsWith(DIST + sep)) && existsSync(file)
        ? file
        : join(DIST, 'index.html')
    try {
      const body = await readFile(target)
      res.writeHead(200, {
        'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
        // The hand-tracking runtime and the voice models are large and local;
        // re-reading them from disk on every launch is pure latency.
        'Cache-Control': 'no-cache',
      })
      res.end(body)
    } catch {
      res.writeHead(404).end('not found')
    }
  })

  return new Promise((resolve, reject) => {
    let port = PORT_RANGE.from
    const tryPort = () => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && port < PORT_RANGE.to) {
          port += 1
          tryPort()
        } else {
          reject(err)
        }
      })
      server.listen(port, '127.0.0.1', () => resolve(`http://localhost:${port}`))
    }
    tryPort()
  })
}

/**
 * The brain, as a child process.
 *
 * Its settings are the ones saved on the machine, not merely the ones this
 * process happened to inherit. A tray app is exactly the thing that gets
 * launched from a terminal opened hours earlier, before the ElevenLabs key or
 * a JARVIS_* switch was saved — and a bridge started that way had no key, so
 * the window could not hear a word and gave no sign why. withSavedSettings()
 * fills those gaps; anything the launching shell does set still wins.
 */
function notifyTerminalError(message) {
  lastError = message
  if (termWin && !termWin.isDestroyed()) {
    termWin.webContents.send('rika:error', message)
  }
}

function startBridge() {
  if (bridgeRestartTimer) {
    clearTimeout(bridgeRestartTimer)
    bridgeRestartTimer = null
  }
  const saved = withSavedSettings()
  bridgePort = Number(saved.env.JARVIS_BRIDGE_PORT) || 8787
  if (saved.filled.length) {
    console.log(`[desktop] read from saved settings: ${saved.filled.join(', ')}`)
  }
  bridgeStartedAt = Date.now()
  // Plain `node`, not this process with ELECTRON_RUN_AS_NODE: the bridge
  // spawns the Claude CLI underneath it, and that flag would be inherited by
  // everything below. The repo already requires Node to exist.
  const proc = spawn('node', [join(ROOT, 'bridge', 'server.mjs')], {
    cwd: ROOT,
    env: saved.env,
    // No `shell: true`. node.exe is a real executable on every platform this
    // runs on, and a shell here would concatenate the path rather than pass it
    // as an argument — which Node now warns about for good reason.
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  bridge = proc
  const log = (prefix) => (d) =>
    String(d)
      .split('\n')
      .filter(Boolean)
      .forEach((line) => console.log(`${prefix} ${line}`))
  proc.stdout.on('data', log('[bridge]'))
  proc.stderr.on('data', log('[bridge!]'))
  proc.on('exit', (code) => {
    console.log(`[desktop] bridge exited (${code})`)
    if (bridge === proc) bridge = null
    if (quitting || restartingBridge) return
    // If it ran cleanly for >30s, reset the crash backoff counter.
    if (Date.now() - bridgeStartedAt > 30_000) bridgeRestarts = 0
    bridgeRestarts += 1
    const delay = Math.min(1000 * 2 ** (bridgeRestarts - 1), 15_000)
    console.warn(`[desktop] bridge crashed — restarting in ${delay}ms (attempt ${bridgeRestarts})`)
    notifyTerminalError(`Brain crashed (code ${code ?? '?'}) — restarting in ${Math.round(delay / 1000)}s…`)
    bridgeRestartTimer = setTimeout(() => {
      bridgeRestartTimer = null
      if (!quitting) startBridge()
    }, delay)
  })
}

function stopBridge() {
  if (bridgeRestartTimer) {
    clearTimeout(bridgeRestartTimer)
    bridgeRestartTimer = null
  }
  const proc = bridge
  if (!proc) return Promise.resolve()
  bridge = null
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    proc.once('exit', done)
    setTimeout(done, 3000)
    try {
      proc.kill()
    } catch {
      done()
    }
  })
}

async function restartBridge() {
  if (restartingBridge) return
  restartingBridge = true
  try {
    await stopBridge()
    bridgeRestarts = 0
    if (!quitting) startBridge()
  } finally {
    restartingBridge = false
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    backgroundColor: '#05070b',
    autoHideMenuBar: true,
    title: 'R.I.K.A.',
    webPreferences: {
      preload: join(ROOT, 'desktop', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // The point of the whole exercise: a hidden window that is not slowed
      // down for being hidden, so the wake word keeps working.
      backgroundThrottling: false,
    },
  })

  /**
   * The microphone, granted once instead of asked every launch.
   *
   * In a browser this is the INITIALISE click plus a permission prompt. Here
   * the page is ours, served from our own loopback origin, so the grant is
   * narrowed to that origin and to media only — everything else is refused.
   */
  const session = win.webContents.session
  // Compared as origins, not as strings: Electron reports the requester as
  // "http://localhost:5173" in one callback and sometimes with a trailing
  // slash in the other, and an === against the wrong one silently refuses the
  // microphone — which looks exactly like a page that simply never woke up.
  const sameOrigin = (url) => {
    try {
      return new URL(url).origin === origin
    } catch {
      return false
    }
  }
  const audio = (permission) => permission === 'media' || permission === 'audioCapture'

  session.setPermissionRequestHandler((contents, permission, callback) => {
    callback(sameOrigin(contents.getURL()) && audio(permission))
  })
  session.setPermissionCheckHandler((_contents, permission, requesting) =>
    sameOrigin(requesting) && audio(permission),
  )

  win.webContents.on('preload-error', (_e, path, error) =>
    console.log(`[desktop] preload failed (${path}): ${error.message}`),
  )

  /**
   * The page's console, in the terminal.
   *
   * A hidden window has no devtools anyone is looking at, so a failure during
   * power-up — a refused microphone, an unreachable bridge — would otherwise
   * be invisible: the app would simply sit there, silent and apparently fine.
   */
  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2 || message.includes('[jarvis]')) console.log(`[face] ${message}`)
  })
  win.webContents.on('did-fail-load', (_e, code, desc) =>
    console.log(`[face] failed to load: ${desc} (${code})`),
  )

  // A link in a HUD panel should open in the real browser, not replace JARVIS.
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(parsed.href)
      }
    } catch {
      // ignore malformed URLs
    }
    return { action: 'deny' }
  })

  // Closing is hiding. Quit from the tray, so a stray Alt-F4 does not take the
  // brain down with it mid-sentence.
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    win.hide()
  })

  /**
   * What the page can actually hear, said out loud at startup.
   *
   * The browser build's keyless path is `webkitSpeechRecognition`, and the
   * trap is that Electron HAS it: the constructor is present, `new` succeeds,
   * the microphone opens and `onaudiostart` fires. It is a shell around
   * Google's speech service, and Chromium builds carry no key for it, so the
   * first utterance comes back `error: network` and the engine dies. The
   * heartbeat rebuilds it and it dies again.
   *
   * Measured here: the wake word can slip through on a first result while the
   * sentence after it never does — which reads as "it ignores me" rather than
   * as a missing credential. So the only honest answer is the bridge's /stt
   * endpoint, and the only honest thing to print is that it is missing.
   */
  win.webContents.once('did-finish-load', () => {
    console.log('[desktop] input mode: always-on voice ("Rika") + Rika Terminal')
  })

  return win.loadURL(origin)
}

function createTerminalWindow() {
  termWin = new BrowserWindow({
    width: 480,
    height: 500,
    minWidth: 340,
    minHeight: 280,
    title: 'Rika',
    backgroundColor: '#0c030a',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(ROOT, 'desktop', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  termWin.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    termWin.hide()
  })

  termWin.webContents.on('did-finish-load', () => {
    if (termWin && !termWin.isDestroyed()) {
      termWin.webContents.send('rika:phase', lastPhase)
      termWin.webContents.send('rika:mic', lastMicEnabled)
      if (lastTurns.length) termWin.webContents.send('rika:turns', lastTurns)
      if (lastError) termWin.webContents.send('rika:error', lastError)
    }
  })

  return termWin.loadFile(join(ROOT, 'desktop', 'terminal.html'))
}

/** A dim reactor ring, drawn rather than shipped, so there is no asset to lose. */
function trayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="#ff6ec7" stroke-width="1.5"/>
    <circle cx="8" cy="8" r="2" fill="#ff6ec7"/>
  </svg>`
  return nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  )
}

function toggleWindow() {
  if (!win) return
  if (win.isVisible() && win.isFocused()) win.hide()
  else {
    win.show()
    win.focus()
  }
}

function toggleTerminal() {
  if (!termWin) return
  if (termWin.isVisible() && termWin.isFocused()) termWin.hide()
  else {
    termWin.show()
    termWin.focus()
  }
}

function setMicFromShell(enabled) {
  lastMicEnabled = Boolean(enabled)
  if (win && !win.isDestroyed()) {
    win.webContents.send('rika:terminal-mic', lastMicEnabled)
  }
  if (termWin && !termWin.isDestroyed()) {
    termWin.webContents.send('rika:mic', lastMicEnabled)
  }
  refreshTrayMenu()
}

function refreshTrayMenu() {
  if (!tray) return
  const menu = Menu.buildFromTemplate([
    { label: 'Show Rika Terminal', click: () => { termWin?.show(); termWin?.focus() } },
    { label: 'Show Rika Reactor', click: () => { win?.show(); win?.focus() } },
    { label: 'Hide All', click: () => { win?.hide(); termWin?.hide() } },
    { type: 'separator' },
    {
      label: 'Microphone',
      type: 'checkbox',
      checked: lastMicEnabled,
      click: (item) => setMicFromShell(item.checked),
    },
    {
      label: 'Start at login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) =>
        app.setLoginItemSettings({
          openAtLogin: item.checked,
          args: app.isPackaged ? ['--hidden'] : [join(ROOT, 'desktop', 'main.mjs'), '--hidden'],
        }),
    },
    {
      label: 'Restart the brain',
      click: () => { void restartBridge() },
    },
    { label: 'Open in browser', click: () => origin && shell.openExternal(origin) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit() } },
  ])
  tray.setContextMenu(menu)
}

function buildTray() {
  tray = new Tray(trayIcon())
  refreshTrayMenu()
  tray.setToolTip('Rika')
  tray.on('click', toggleTerminal)
}

let lastPhase = 'dormant'
let lastTurns = []
let lastError = null
let lastMicEnabled = true

function watchPhase() {
  ipcMain.on('jarvis:phase', (_event, phase) => {
    lastPhase = String(phase || 'dormant')
    console.log(`[face] phase: ${lastPhase}`)
    if (termWin && !termWin.isDestroyed()) {
      termWin.webContents.send('rika:phase', lastPhase)
    }
  })

  ipcMain.on('rika:turns', (_event, turns) => {
    if (Array.isArray(turns)) lastTurns = turns
    if (termWin && !termWin.isDestroyed()) {
      termWin.webContents.send('rika:turns', turns)
    }
  })

  ipcMain.on('rika:error', (_event, error) => {
    lastError = error || null
    if (termWin && !termWin.isDestroyed()) {
      termWin.webContents.send('rika:error', error)
    }
  })

  ipcMain.on('rika:mic', (_event, enabled) => {
    lastMicEnabled = Boolean(enabled)
    console.log(`[face] mic: ${lastMicEnabled ? 'on' : 'off'}`)
    if (termWin && !termWin.isDestroyed()) {
      termWin.webContents.send('rika:mic', lastMicEnabled)
    }
    refreshTrayMenu()
  })

  ipcMain.on('rika:terminal-send', (_event, text) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('rika:terminal-send', text)
    }
  })

  ipcMain.on('rika:terminal-stop', () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('rika:terminal-stop')
    }
  })

  ipcMain.on('rika:terminal-mic', (_event, enabled) => {
    setMicFromShell(enabled)
  })

  ipcMain.on('rika:terminal-pin', (_event, flag) => {
    if (termWin && !termWin.isDestroyed()) {
      termWin.setAlwaysOnTop(Boolean(flag))
    }
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const target = termWin ?? win
    if (!target) return
    if (target.isMinimized()) target.restore()
    target.show()
    target.focus()
  })

  app
    .whenReady()
    .then(async () => {
      if (!existsSync(join(DIST, 'index.html'))) {
        console.error('[desktop] dist/ is missing — run `npm run build` first.')
        app.quit()
        return
      }
      origin = await serveFace()
      console.log(`[desktop] serving the face on ${origin}`)
      startBridge()
      // Wait until the bridge HTTP/WS server is actually listening before loading
      // the renderer, so /health and /tts never race against bridge startup.
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${bridgePort}/health`)
          if (r.ok) break
        } catch {
          // still starting
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      watchPhase()
      await createWindow()
      await createTerminalWindow()
      buildTray()
      if (!globalShortcut.register('Control+Alt+J', toggleWindow)) {
        console.warn('[desktop] failed to register global shortcut Ctrl+Alt+J')
      }
      if (!globalShortcut.register('Control+Alt+R', toggleTerminal)) {
        console.warn('[desktop] failed to register global shortcut Ctrl+Alt+R')
      }
      // Launched by the login item, or by hand with --hidden: stay out of sight.
      // Otherwise show ONLY the compact Rika Terminal window (reactor stays
      // hidden in the background driving the bridge & voice engine).
      if (!process.argv.includes('--hidden')) {
        termWin.show()
        termWin.moveTop()
        termWin.focus()
      }
      console.log(`[desktop] ready — Rika Terminal visible=${termWin.isVisible()} (Ctrl+Alt+R)`)
    })
    .catch((err) => {
      console.error('[desktop] startup failed:', err)
      app.quit()
    })

  app.on('window-all-closed', () => {}) // tray app: outliving its window is the point
  app.on('before-quit', () => { quitting = true })
  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    stopBridge()
  })
}
