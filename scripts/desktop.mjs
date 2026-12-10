/**
 * Launch Rika's Electron desktop shell cleanly even when invoked from inside
 * an Electron-based IDE terminal (which sets ELECTRON_RUN_AS_NODE=1).
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = dirname(dirname(fileURLToPath(import.meta.url)))

function newestMtime(dir) {
  let latest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      latest = Math.max(latest, newestMtime(full))
    } else {
      latest = Math.max(latest, statSync(full).mtimeMs)
    }
  }
  return latest
}

function ensureFreshDist() {
  const distIndex = join(root, 'dist', 'index.html')
  const needsBuild =
    !existsSync(distIndex) ||
    Math.max(
      newestMtime(join(root, 'src')),
      existsSync(join(root, 'index.html')) ? statSync(join(root, 'index.html')).mtimeMs : 0,
    ) > statSync(distIndex).mtimeMs

  if (!needsBuild) return
  console.log('[rika] src/ is newer than dist/ — rebuilding frontend before launch...')
  const res = spawnSync('npm', ['run', 'build'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (res.status !== 0) {
    process.exit(res.status ?? 1)
  }
}

ensureFreshDist()

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronPath, [join(root, 'desktop', 'main.mjs'), ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdio: 'inherit',
})

child.on('exit', (code) => process.exit(code ?? 0))
