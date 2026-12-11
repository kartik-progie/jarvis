/**
 * Preload bridge for both the main Rika interface window and the compact
 * Rika Terminal window. Context isolation stays on; only explicit, narrow
 * channels are exposed.
 */
const { contextBridge, ipcRenderer } = require('electron')

const PHASES = new Set([
  'offline',
  'boot',
  'dormant',
  'waking',
  'listening',
  'thinking',
  'tooling',
  'speaking',
])

console.log('[jarvis] desktop preload ready')

// Main Rika reactor window API
contextBridge.exposeInMainWorld('jarvisDesktop', {
  phase: (phase) => {
    if (typeof phase === 'string' && PHASES.has(phase)) {
      ipcRenderer.send('jarvis:phase', phase)
    }
  },
  turns: (turns) => {
    if (Array.isArray(turns)) {
      ipcRenderer.send('rika:turns', turns)
    }
  },
  error: (error) => {
    ipcRenderer.send('rika:error', typeof error === 'string' ? error : null)
  },
  mic: (enabled) => {
    ipcRenderer.send('rika:mic', Boolean(enabled))
  },
  onTerminalSend: (cb) => {
    const handler = (_event, text) => {
      if (typeof text === 'string') cb(text)
    }
    ipcRenderer.on('rika:terminal-send', handler)
    return () => ipcRenderer.removeListener('rika:terminal-send', handler)
  },
  onTerminalStop: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('rika:terminal-stop', handler)
    return () => ipcRenderer.removeListener('rika:terminal-stop', handler)
  },
  onTerminalMic: (cb) => {
    const handler = (_event, enabled) => cb(Boolean(enabled))
    ipcRenderer.on('rika:terminal-mic', handler)
    return () => ipcRenderer.removeListener('rika:terminal-mic', handler)
  },
})

// Compact Rika Terminal window API
contextBridge.exposeInMainWorld('rikaTerminal', {
  send: (text) => {
    if (typeof text === 'string' && text.trim()) {
      ipcRenderer.send('rika:terminal-send', text)
    }
  },
  stop: () => {
    ipcRenderer.send('rika:terminal-stop')
  },
  setMic: (enabled) => {
    ipcRenderer.send('rika:terminal-mic', Boolean(enabled))
  },
  setAlwaysOnTop: (flag) => {
    ipcRenderer.send('rika:terminal-pin', Boolean(flag))
  },
  onTurns: (cb) => {
    const handler = (_event, turns) => cb(turns)
    ipcRenderer.on('rika:turns', handler)
    return () => ipcRenderer.removeListener('rika:turns', handler)
  },
  onPhase: (cb) => {
    const handler = (_event, phase) => cb(phase)
    ipcRenderer.on('rika:phase', handler)
    return () => ipcRenderer.removeListener('rika:phase', handler)
  },
  onError: (cb) => {
    const handler = (_event, error) => cb(error)
    ipcRenderer.on('rika:error', handler)
    return () => ipcRenderer.removeListener('rika:error', handler)
  },
  onMic: (cb) => {
    const handler = (_event, enabled) => cb(Boolean(enabled))
    ipcRenderer.on('rika:mic', handler)
    return () => ipcRenderer.removeListener('rika:mic', handler)
  },
})
