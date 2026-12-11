/**
 * Settings saved on the machine, whatever shell happened to start JARVIS.
 *
 * Every JARVIS_* variable and ELEVENLABS_API_KEY is read from process.env, and
 * a process only ever sees the environment it was born with. On Windows that
 * is a trap: `setx` and the System dialog write to the registry, and only
 * processes started *afterwards* see the change. A terminal opened before the
 * key was set — including one an editor or another app opened for you hours
 * ago — launches a bridge that silently has no key, no model choice and none
 * of the switches.
 *
 * Measured, which is why this file exists: a bridge started from a PowerShell
 * that predated the key reported `{"tts":false,"stt":false}` while the key sat
 * in the registry. Under Electron that means no speech recognition at all, so
 * JARVIS looked alive, heard nothing, and could do nothing — and nothing about
 * it said why.
 *
 * Used by the launchers, not by the bridge itself. `npm start` and
 * `npm run desktop` are how a person starts JARVIS, and they should recover
 * what that person saved. The bridge run directly stays exactly what its
 * environment says — the tests start it against a throwaway home and rely on
 * an unset variable meaning its default, and reading the real registry from
 * inside the bridge leaked this machine's settings straight into them.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OURS =
  /^(JARVIS_[A-Z0-9_]+|ELEVENLABS_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY|DEEPSEEK_API_KEY)$/
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function dotEnvLocal() {
  const file = join(ROOT, '.env.local')
  if (!existsSync(file)) return {}
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  const found = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const name = trimmed.slice(0, eq).trim()
    if (!OURS.test(name)) continue
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (value) found[name] = value
  }
  return found
}

function savedUserEnvironment() {
  if (process.platform !== 'win32') return {}
  let out
  try {
    out = execFileSync('reg', ['query', 'HKCU\\Environment'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    })
  } catch {
    return {}
  }
  const found = {}
  for (const line of out.split(/\r?\n/)) {
    // "    NAME    REG_SZ    value" — the value can itself contain spaces.
    const m = line.match(/^\s+(\S+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/)
    if (m && OURS.test(m[1])) found[m[1]] = m[2]
  }
  return found
}

/**
 * `base` with any saved JARVIS setting it lacks filled in.
 *
 * The shell still wins when it has a value — `JARVIS_MODEL=... npm start` for a
 * one-off keeps working. Saved settings only fill what is missing. Returns the
 * names it filled so the launcher can say so; never the values, since one of
 * them is a credential.
 */
export function withSavedSettings(base = process.env) {
  const env = { ...base }
  const filled = []
  // .env.local takes precedence over Windows registry defaults, while explicit
  // shell environment variables always win over both.
  for (const source of [dotEnvLocal(), savedUserEnvironment()]) {
    for (const [name, value] of Object.entries(source)) {
      if (env[name] === undefined || env[name] === '') {
        env[name] = value
        filled.push(name)
      }
    }
  }
  return { env, filled }
}
