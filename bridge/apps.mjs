import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { execFile, spawn } from 'node:child_process'
import { z } from 'zod'

/**
 * Opening the user's own applications.
 *
 * Everything installed on Windows that has a Start Menu entry — desktop
 * programs, Store apps, and web apps Chrome or Edge installed as apps — is
 * listed by `Get-StartApps`, each with an AppID. `explorer.exe
 * shell:AppsFolder\<AppID>` launches any of them the way a click would, so one
 * mechanism covers Spotify, ChatGPT, Chrome and the rest, with no table of
 * paths to keep up to date.
 *
 * It is a launcher, not a driver. It starts the app; it does not click inside
 * it. Names are matched by the bridge, not guessed by the model, and an
 * ambiguous name comes back as a list to choose from rather than a coin toss.
 *
 * Windows only.
 */

const LIST_SCRIPT = `Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress`

let cache = { at: 0, apps: [] }
const CACHE_MS = 60_000

function installedApps() {
  if (Date.now() - cache.at < CACHE_MS && cache.apps.length) return Promise.resolve(cache.apps)
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Opening apps is only built for Windows so far.'))
      return
    }
    const encoded = Buffer.from(LIST_SCRIPT, 'utf16le').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).trim().split('\n')[0]))
        try {
          const parsed = JSON.parse(stdout)
          const apps = (Array.isArray(parsed) ? parsed : [parsed])
            .filter((a) => a?.Name && a?.AppID)
            .map((a) => ({ name: String(a.Name), id: String(a.AppID) }))
          cache = { at: Date.now(), apps }
          resolve(apps)
        } catch {
          reject(new Error('Could not read the list of installed apps.'))
        }
      },
    )
  })
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Spoken names drift: "chat gpt", "the spotify app", "google chrome browser". */
const FILLER = new Set(['the', 'app', 'application', 'desktop', 'browser', 'program'])

/**
 * Best matches first. Exact beats prefix beats substring beats shared words, and
 * only the top tier is returned, so "chrome" finds Google Chrome and not every
 * Chrome-installed web app alongside it.
 */
export function rank(apps, query) {
  const words = norm(query)
    .split(' ')
    .filter((w) => w && !FILLER.has(w))
  const q = words.join(' ')
  if (!q) return []
  const squashed = q.replace(/ /g, '')

  const scored = apps
    .map((a) => {
      const n = norm(a.name)
      const flat = n.replace(/ /g, '')
      let s = 0
      if (n === q || flat === squashed) s = 100
      else if (n.startsWith(q) || flat.startsWith(squashed)) s = 80
      else if (n.includes(q) || flat.includes(squashed)) s = 60
      else if (words.every((w) => n.includes(w))) s = 40
      // Prefer the plain app over its siblings: "Spotify" over "Spotify Uninstall".
      if (s) s -= Math.min(15, Math.floor(n.length / 4))
      return { ...a, s }
    })
    .filter((a) => a.s > 0)
    .sort((a, b) => b.s - a.s)

  if (!scored.length) return []
  const top = scored[0].s
  return scored.filter((a) => a.s >= top - 5)
}

function launch(id) {
  // No shell, and the AppID is an argument rather than part of a command line.
  spawn('explorer.exe', [`shell:AppsFolder\\${id}`], { detached: true, stdio: 'ignore' }).unref()
}

const OPEN = `Open an application installed on the user's computer.

Works for anything with a Start Menu entry: desktop programs (Chrome, VS Code),
Store apps (Spotify, ChatGPT, Claude), and web apps installed from a browser
(YouTube). Pass the name as the user said it.

It only starts the app. It cannot click or type inside it afterwards. If the
name matches several apps it returns the choices; ask which one they meant.
If nothing matches, say the app is not installed — and for a website, offer to
open it in the browser instead (\`open_url\`).`

const LIST = `List installed applications whose name contains a word. Use it when the
user asks what apps they have, or when \`open_app\` found nothing and you want to
check for a differently-named match.`

const URL_DESC = `Open a web address in the user's default browser. Use it for "open youtube.com"
or when an app is not installed but the website would do. http and https only.`

export function appsServer() {
  const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] })

  return createSdkMcpServer({
    name: 'jarvis_apps',
    version: '1.0.0',
    instructions: "Launches the user's installed apps and opens web addresses.",
    alwaysLoad: true,
    tools: [
      tool(
        'open_app',
        OPEN,
        { name: z.string().describe('The app, as the user said it: "spotify", "chrome", "chat gpt".') },
        async (args) => {
          let apps
          try {
            apps = await installedApps()
          } catch (err) {
            return fail(`Could not look up installed apps: ${err.message} Say so in one sentence.`)
          }
          const hits = rank(apps, String(args.name ?? ''))
          if (!hits.length) {
            return fail(
              `No installed app matches "${args.name}". Say it is not installed; ` +
                'if it is a website, offer to open it in the browser.',
            )
          }
          if (hits.length > 1) {
            return {
              content: [
                {
                  type: 'text',
                  text:
                    `Several apps match "${args.name}": ${hits.slice(0, 6).map((h) => h.name).join(', ')}. ` +
                    'Nothing was opened. Ask which one, in a short spoken sentence.',
                },
              ],
            }
          }
          launch(hits[0].id)
          return { content: [{ type: 'text', text: `Opened ${hits[0].name}.` }] }
        },
      ),
      tool(
        'list_apps',
        LIST,
        { contains: z.string().optional().catch(undefined).describe('A word to filter by.') },
        async (args) => {
          try {
            const apps = await installedApps()
            const q = norm(String(args.contains ?? ''))
            const names = apps
              .map((a) => a.name)
              .filter((n) => !q || norm(n).includes(q))
              .sort()
              .slice(0, 60)
            return { content: [{ type: 'text', text: names.join(', ') || 'No matching apps.' }] }
          } catch (err) {
            return fail(`Could not list apps: ${err.message}`)
          }
        },
      ),
      tool(
        'open_url',
        URL_DESC,
        { url: z.string().describe('A full http or https address.') },
        async (args) => {
          let u
          try {
            u = new URL(String(args.url))
          } catch {
            return fail('That is not a valid address.')
          }
          if (u.protocol !== 'https:' && u.protocol !== 'http:') {
            return fail('Only http and https addresses can be opened.')
          }
          // `start` through cmd would let a crafted URL carry extra commands; the
          // default-browser handoff via rundll32 takes the address as one argument.
          spawn('rundll32.exe', ['url.dll,FileProtocolHandler', u.href], {
            detached: true,
            stdio: 'ignore',
          }).unref()
          return { content: [{ type: 'text', text: `Opened ${u.hostname} in the browser.` }] }
        },
      ),
    ],
  })
}
