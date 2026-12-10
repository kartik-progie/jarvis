/**
 * Launch Rika's Electron desktop shell cleanly even when invoked from inside
 * an Electron-based IDE terminal (which sets ELECTRON_RUN_AS_NODE=1).
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = dirname(dirname(fileURLToPath(import.meta.url)))

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronPath, [join(root, 'desktop', 'main.mjs'), ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdio: 'inherit',
})

child.on('exit', (code) => process.exit(code ?? 0))
