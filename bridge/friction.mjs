import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { z } from 'zod'
import { geminiKey, geminiModel } from './llm.mjs'
import { createSystemToolkit } from './system.mjs'

/**
 * Tier 1 — Everyday Friction Killers for Rika / JARVIS (Windows).
 *
 * Four high-leverage daily workflows:
 *   1. Clipboard Copilot     — read, write/paste-back, searchable history, save to notes.
 *   2. Smart File Hygiene    — find files by keyword/type/age, categorize Downloads,
 *                              and vision-rename screenshots (with dry-run + confirm).
 *   3. Chrome Profile Switch — read Chrome's `Local State` at runtime and launch the
 *                              requested profile (asking when display names collide).
 *   4. Custom Routines       — voice-triggered multi-step macros (Study, Gaming, Chill,
 *                              plus user-defined routines stored in ~/.jarvis/routines.json).
 *
 * Exposes both `frictionServer()` (Claude Agent SDK MCP server) and
 * `createFrictionToolkit()` (Gemini function-calling bridge path).
 */

export const FRICTION_READ_TOOLS = new Set([
  'clipboard_read',
  'clipboard_history',
  'files_find',
  'chrome_profiles',
  'routine_list',
  'routine_run',
])

export const FRICTION_WRITE_TOOLS = new Set([
  'clipboard_write',
  'clipboard_save_note',
  'files_organize_downloads',
  'files_rename_screenshots',
  'routine_save',
  'routine_delete',
])

const DATA_DIR = () => join(homedir(), '.jarvis')
const CLIPBOARD_HISTORY_FILE = () => join(DATA_DIR(), 'clipboard-history.json')
const ROUTINES_FILE = () => join(DATA_DIR(), 'routines.json')
const NOTES_DIR = () => join(homedir(), 'Documents', 'Rika Notes')

const MAX_CLIPBOARD_HISTORY = 50

export const DEFAULT_ROUTINES = {
  'study mode': {
    name: 'study mode',
    description: 'Enable Do Not Disturb, dim brightness to 45%, set volume to 25%, and open VS Code.',
    steps: [
      { type: 'dnd', enabled: true },
      { type: 'brightness', level: 45 },
      { type: 'volume', level: 25 },
      { type: 'open_app', app: 'Visual Studio Code' },
    ],
  },
  'gaming mode': {
    name: 'gaming mode',
    description: 'Enable Do Not Disturb, set brightness to 85%, and set volume to 70%.',
    steps: [
      { type: 'dnd', enabled: true },
      { type: 'brightness', level: 85 },
      { type: 'volume', level: 70 },
    ],
  },
  'chill mode': {
    name: 'chill mode',
    description: 'Turn on Night Light, dim brightness to 40%, and toggle media playback.',
    steps: [
      { type: 'night_light', enabled: true },
      { type: 'brightness', level: 40 },
      { type: 'media', action: 'play_pause' },
    ],
  },
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

const CATEGORY_MAP = new Map([
  // Documents
  ['.pdf', 'Documents'],
  ['.doc', 'Documents'],
  ['.docx', 'Documents'],
  ['.txt', 'Documents'],
  ['.md', 'Documents'],
  ['.rtf', 'Documents'],
  ['.odt', 'Documents'],
  ['.ppt', 'Documents'],
  ['.pptx', 'Documents'],
  ['.xls', 'Documents'],
  ['.xlsx', 'Documents'],
  ['.csv', 'Documents'],
  ['.epub', 'Documents'],
  // Images
  ['.png', 'Images'],
  ['.jpg', 'Images'],
  ['.jpeg', 'Images'],
  ['.webp', 'Images'],
  ['.gif', 'Images'],
  ['.bmp', 'Images'],
  ['.svg', 'Images'],
  ['.ico', 'Images'],
  ['.heic', 'Images'],
  // Videos
  ['.mp4', 'Videos'],
  ['.mkv', 'Videos'],
  ['.mov', 'Videos'],
  ['.avi', 'Videos'],
  ['.webm', 'Videos'],
  ['.wmv', 'Videos'],
  // Audio
  ['.mp3', 'Audio'],
  ['.wav', 'Audio'],
  ['.flac', 'Audio'],
  ['.aac', 'Audio'],
  ['.ogg', 'Audio'],
  ['.m4a', 'Audio'],
  // Archives
  ['.zip', 'Archives'],
  ['.rar', 'Archives'],
  ['.7z', 'Archives'],
  ['.tar', 'Archives'],
  ['.gz', 'Archives'],
  ['.bz2', 'Archives'],
  // Installers
  ['.exe', 'Installers'],
  ['.msi', 'Installers'],
  ['.msix', 'Installers'],
  ['.appx', 'Installers'],
  ['.iso', 'Installers'],
  // Code
  ['.js', 'Code'],
  ['.mjs', 'Code'],
  ['.ts', 'Code'],
  ['.tsx', 'Code'],
  ['.py', 'Code'],
  ['.json', 'Code'],
  ['.html', 'Code'],
  ['.css', 'Code'],
  ['.sql', 'Code'],
  ['.ps1', 'Code'],
  ['.sh', 'Code'],
  ['.c', 'Code'],
  ['.cpp', 'Code'],
  ['.java', 'Code'],
])

export function categorizeFileExtension(ext) {
  const clean = String(ext || '').trim().toLowerCase()
  const dotted = clean.startsWith('.') ? clean : clean ? `.${clean}` : ''
  return CATEGORY_MAP.get(dotted) ?? 'Other'
}

export function sanitizeFilenameSlug(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64)
  return cleaned || fallback
}

export function isScreenshotFilename(name) {
  const base = basename(String(name || '')).toLowerCase()
  return (
    /^(screenshot|capture|snip|snipaste|screen[-_ ]shot)/i.test(base) ||
    /^img_\d+/i.test(base)
  )
}

export function updateClipboardHistory(history, text, now = Date.now(), maxItems = MAX_CLIPBOARD_HISTORY) {
  const clean = String(text ?? '')
  if (!clean.trim()) return Array.isArray(history) ? history : []
  const list = Array.isArray(history) ? [...history] : []
  if (list.length > 0 && list[0]?.text === clean) {
    list[0] = { ...list[0], at: now }
    return list.slice(0, maxItems)
  }
  return [{ text: clean, at: now }, ...list.filter((item) => item?.text !== clean)].slice(0, maxItems)
}

export function searchClipboardHistory(history, query = '', limit = 10) {
  const list = Array.isArray(history) ? history : []
  const q = String(query || '').trim().toLowerCase()
  const cap = Math.max(1, Math.min(25, Number(limit) || 10))
  if (!q) return list.slice(0, cap)
  const words = q.split(/\s+/).filter(Boolean)
  return list
    .filter((entry) => {
      const hay = String(entry?.text ?? '').toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    .slice(0, cap)
}

export function parseChromeProfiles(localStateJson) {
  const parsed = typeof localStateJson === 'string' ? JSON.parse(localStateJson) : localStateJson
  const cache = parsed?.profile?.info_cache
  if (!cache || typeof cache !== 'object') return []
  return Object.entries(cache)
    .map(([dir, info]) => ({
      dir,
      name: String(info?.name || dir).trim(),
      gaiaName: String(info?.gaia_name || '').trim(),
      userName: String(info?.user_name || '').trim(),
    }))
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

export function matchChromeProfile(profiles, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q || !Array.isArray(profiles) || !profiles.length) {
    return { status: 'none', matches: [] }
  }
  const scored = profiles
    .map((p) => {
      const fields = [p.name, p.gaiaName, p.userName, p.dir].map((v) => v.toLowerCase()).filter(Boolean)
      let score = 0
      for (const f of fields) {
        if (f === q) score = Math.max(score, 100)
        else if (f.startsWith(q)) score = Math.max(score, 80)
        else if (f.includes(q)) score = Math.max(score, 60)
      }
      if (!score) {
        const words = q.split(/\s+/).filter(Boolean)
        const joined = fields.join(' ')
        if (words.length && words.every((w) => joined.includes(w))) score = 40
      }
      return { profile: p, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)

  if (!scored.length) return { status: 'none', matches: [] }
  const top = scored[0].score
  const tied = scored.filter((x) => x.score === top).map((x) => x.profile)
  if (tied.length === 1) return { status: 'matched', matches: tied }
  return { status: 'ambiguous', matches: tied }
}

export function resolveSafeUserFolder(folder, home = homedir()) {
  const homeNorm = resolve(home)
  const raw = String(folder || 'downloads').trim()
  const key = raw.toLowerCase()
  const known = {
    downloads: join(homeNorm, 'Downloads'),
    documents: join(homeNorm, 'Documents'),
    desktop: join(homeNorm, 'Desktop'),
    pictures: join(homeNorm, 'Pictures'),
    screenshots: join(homeNorm, 'Pictures', 'Screenshots'),
    notes: join(homeNorm, 'Documents', 'Rika Notes'),
  }
  const candidate = known[key] ?? (isAbsolute(raw) ? resolve(raw) : resolve(homeNorm, raw))
  const rel = relative(homeNorm, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Folder must be inside your user home directory.')
  }
  return normalize(candidate)
}

// ---------------------------------------------------------------------------
// PowerShell & OS helpers
// ---------------------------------------------------------------------------

function ok(text) {
  return { isError: false, text }
}

function err(text) {
  return { isError: true, text }
}

function runPowerShell(script, extraEnv = {}, timeoutMs = 15_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (process.platform !== 'win32') {
      rejectPromise(new Error('Everyday Windows controls are only supported on Windows.'))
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
        env: { ...process.env, ...extraEnv },
      },
      (error, stdout, stderr) => {
        if (error) {
          const msg = String(stderr || stdout || error.message).trim().split(/\r?\n/)[0]
          rejectPromise(new Error(msg || 'PowerShell command failed.'))
          return
        }
        resolvePromise(String(stdout ?? ''))
      },
    )
  })
}

async function readWindowsClipboard() {
  const out = await runPowerShell('Get-Clipboard -Raw')
  return out.replace(/\r\n$/, '')
}

async function writeWindowsClipboard(text, pasteBack = false) {
  const b64 = Buffer.from(String(text ?? ''), 'utf8').toString('base64')
  const script = `
$bytes = [Convert]::FromBase64String($env:JARVIS_CLIP_B64)
$txt = [System.Text.Encoding]::UTF8.GetString($bytes)
Set-Clipboard -Value $txt
if ($env:JARVIS_CLIP_PASTE -eq '1') {
  Start-Sleep -Milliseconds 140
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.SendKeys]::SendWait('^v')
}
`
  await runPowerShell(script, {
    JARVIS_CLIP_B64: b64,
    JARVIS_CLIP_PASTE: pasteBack ? '1' : '0',
  })
}

async function loadClipboardHistory() {
  try {
    const raw = await readFile(CLIPBOARD_HISTORY_FILE(), 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function saveClipboardHistory(history) {
  await mkdir(DATA_DIR(), { recursive: true })
  await writeFile(CLIPBOARD_HISTORY_FILE(), JSON.stringify(history, null, 2), 'utf8')
}

async function loadRoutines() {
  try {
    const raw = await readFile(ROUTINES_FILE(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      return { ...DEFAULT_ROUTINES, ...parsed }
    }
  } catch {
    // seed defaults on first access
  }
  return { ...DEFAULT_ROUTINES }
}

async function saveRoutines(routines) {
  await mkdir(DATA_DIR(), { recursive: true })
  await writeFile(ROUTINES_FILE(), JSON.stringify(routines, null, 2), 'utf8')
}

function chromeExePath() {
  const candidates = [
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

function chromeLocalStatePath() {
  return join(
    process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    'Google',
    'Chrome',
    'User Data',
    'Local State',
  )
}

async function readChromeProfiles() {
  const statePath = chromeLocalStatePath()
  if (!existsSync(statePath)) {
    throw new Error('Google Chrome Local State file was not found on this machine.')
  }
  const raw = await readFile(statePath, 'utf8')
  return parseChromeProfiles(raw)
}

function launchChromeProfile(dir, url = '') {
  const exe = chromeExePath()
  if (!exe) throw new Error('Google Chrome executable was not found.')
  const args = [`--profile-directory=${dir}`]
  if (url) {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http:// or https:// URLs can be opened.')
    }
    args.push(parsed.href)
  }
  const child = spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.unref()
}

async function uniqueDestinationPath(dir, filename) {
  const ext = extname(filename)
  const stem = filename.slice(0, filename.length - ext.length)
  let candidate = join(dir, filename)
  let n = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${n})${ext}`)
    n++
  }
  return candidate
}

async function walkFiles(rootDir, maxDepth = 3, depth = 0, out = []) {
  let entries
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      if (depth < maxDepth && entry.name !== 'node_modules' && entry.name !== '.git') {
        await walkFiles(full, maxDepth, depth + 1, out)
      }
    } else if (entry.isFile()) {
      try {
        const st = await stat(full)
        out.push({ path: full, name: entry.name, size: st.size, mtimeMs: st.mtimeMs })
      } catch {
        // skip unreadable file
      }
    }
  }
  return out
}

async function suggestScreenshotNameWithGemini(filePath) {
  const key = geminiKey()
  if (!key) return null
  const ext = extname(filePath).toLowerCase()
  const mime =
    ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/png'
  const bytes = await readFile(filePath)
  if (bytes.length > 6 * 1024 * 1024) return null
  const model = geminiModel()
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent` +
    `?key=${encodeURIComponent(key)}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: mime, data: bytes.toString('base64') } },
            {
              text:
                'Give a very short 3 to 6 word lowercase filename slug describing what is in this screenshot ' +
                '(e.g. "vscode-typescript-error" or "youtube-physics-lecture"). ' +
                'Return ONLY the slug, no file extension, no quotes, no punctuation.',
            },
          ],
        },
      ],
      generationConfig: { temperature: 0.1 },
    }),
  })
  if (!res.ok) return null
  const data = await res.json()
  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim()
  return sanitizeFilenameSlug(text, '') || null
}

async function launchStartAppByName(query) {
  const q = String(query || '').trim()
  if (!q) throw new Error('App name is empty.')
  const script = `
$q = $env:JARVIS_APP_QUERY.ToLower()
$apps = Get-StartApps | Where-Object { $_.Name -and $_.AppID }
$hit = $apps | Where-Object { $_.Name.ToLower() -eq $q } | Select-Object -First 1
if (-not $hit) { $hit = $apps | Where-Object { $_.Name.ToLower().StartsWith($q) } | Select-Object -First 1 }
if (-not $hit) { $hit = $apps | Where-Object { $_.Name.ToLower().Contains($q) } | Select-Object -First 1 }
if (-not $hit) { Write-Output ''; exit 0 }
Start-Process explorer.exe -ArgumentList ('shell:AppsFolder\\' + $hit.AppID)
Write-Output $hit.Name
`
  const matched = (await runPowerShell(script, { JARVIS_APP_QUERY: q })).trim()
  if (!matched) throw new Error(`No installed app matched "${q}".`)
  return matched
}

// ---------------------------------------------------------------------------
// Toolkit (shared by Gemini declarations + Claude Agent SDK MCP server)
// ---------------------------------------------------------------------------

export function createFrictionToolkit() {
  const sys = createSystemToolkit()

  const specs = [
    // -- 1. Clipboard Copilot -----------------------------------------------
    {
      name: 'clipboard_read',
      requiresConfirmation: false,
      description:
        'Read the current Windows clipboard text and save it to local clipboard history. ' +
        'Use when the user asks to summarize, explain, translate, or fix what they just copied.',
      zodSchema: {},
      jsonSchema: { type: 'OBJECT', properties: {} },
      async execute() {
        try {
          const text = await readWindowsClipboard()
          if (!text.trim()) return err('Clipboard is currently empty (or holds non-text data).')
          const hist = await loadClipboardHistory()
          await saveClipboardHistory(updateClipboardHistory(hist, text))
          const preview = text.length > 4000 ? `${text.slice(0, 4000)}\n...(truncated)` : text
          return ok(`Clipboard (${text.length} chars):\n${preview}`)
        } catch (e) {
          return err(`Could not read clipboard: ${e.message}`)
        }
      },
    },

    {
      name: 'clipboard_write',
      requiresConfirmation: false,
      description:
        'Write text to the Windows clipboard, and optionally paste it directly into the ' +
        'currently focused app (paste: true). Use for "fix the grammar in my clipboard and paste it back".',
      zodSchema: {
        text: z.string().min(1).describe('Text to place on the clipboard.'),
        paste: z.boolean().optional().describe('If true, send Ctrl+V after updating clipboard.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          text: { type: 'STRING', description: 'Text to place on the clipboard.' },
          paste: { type: 'BOOLEAN', description: 'If true, paste into the active window via Ctrl+V.' },
        },
        required: ['text'],
      },
      async execute(args) {
        const text = String(args?.text ?? '')
        if (!text.trim()) return err('Provide non-empty text to write to the clipboard.')
        const paste = Boolean(args?.paste)
        try {
          await writeWindowsClipboard(text, paste)
          const hist = await loadClipboardHistory()
          await saveClipboardHistory(updateClipboardHistory(hist, text))
          return ok(paste ? 'Updated clipboard and pasted it.' : 'Updated clipboard.')
        } catch (e) {
          return err(`Could not write clipboard: ${e.message}`)
        }
      },
    },

    {
      name: 'clipboard_history',
      requiresConfirmation: false,
      description:
        'Search or list recent text snippets saved in clipboard history.',
      zodSchema: {
        query: z.string().optional().describe('Optional keyword filter.'),
        limit: z.number().int().min(1).max(20).optional().describe('Max entries to return (default 8).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING', description: 'Optional keyword filter.' },
          limit: { type: 'INTEGER', description: 'Max entries to return (default 8).' },
        },
      },
      async execute(args) {
        const hist = await loadClipboardHistory()
        const hits = searchClipboardHistory(hist, args?.query ?? '', args?.limit ?? 8)
        if (!hits.length) {
          return ok(args?.query ? `No clipboard history entries matching "${args.query}".` : 'Clipboard history is empty.')
        }
        const lines = hits.map((h, i) => {
          const when = new Date(h.at).toLocaleString()
          const snippet = String(h.text).replace(/\s+/g, ' ').slice(0, 140)
          return `${i + 1}. [${when}] ${snippet}`
        })
        return ok(lines.join('\n'))
      },
    },

    {
      name: 'clipboard_save_note',
      requiresConfirmation: false,
      description:
        'Save the current clipboard (or provided text) as a markdown note in Documents/Rika Notes.',
      zodSchema: {
        title: z.string().optional().describe('Short note title (used for the filename).'),
        text: z.string().optional().describe('Optional text to save; defaults to current clipboard.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING', description: 'Short note title (used for the filename).' },
          text: { type: 'STRING', description: 'Optional text to save; defaults to current clipboard.' },
        },
      },
      async execute(args) {
        try {
          const body = String(args?.text || '').trim() || (await readWindowsClipboard()).trim()
          if (!body) return err('Nothing to save — clipboard is empty and no text was provided.')
          await mkdir(NOTES_DIR(), { recursive: true })
          const date = new Date().toISOString().slice(0, 10)
          const slug = sanitizeFilenameSlug(args?.title || body.slice(0, 40), 'note')
          const target = await uniqueDestinationPath(NOTES_DIR(), `${date}-${slug}.md`)
          const heading = args?.title ? `# ${args.title}\n\n` : ''
          await writeFile(target, `${heading}${body}\n`, 'utf8')
          return ok(`Saved note as ${basename(target)} in Documents/Rika Notes.`)
        } catch (e) {
          return err(`Could not save note: ${e.message}`)
        }
      },
    },

    // -- 2. Smart File Hygiene ----------------------------------------------
    {
      name: 'files_find',
      requiresConfirmation: false,
      description:
        'Find files in Downloads, Documents, Desktop, or Pictures by keyword, extension (e.g. "pdf"), ' +
        'and/or recency in days (e.g. 30 for last month).',
      zodSchema: {
        query: z.string().optional().describe('Keywords to match in the filename.'),
        extension: z.string().optional().describe('Optional file extension filter, e.g. "pdf" or "png".'),
        folder: z.string().optional().describe('Folder: downloads, documents, desktop, pictures, or "all" (default all).'),
        daysAgo: z.number().int().positive().optional().describe('Only files modified within this many days.'),
        limit: z.number().int().min(1).max(30).optional().describe('Max results (default 10).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING', description: 'Keywords to match in the filename.' },
          extension: { type: 'STRING', description: 'Optional extension filter, e.g. "pdf".' },
          folder: { type: 'STRING', description: 'downloads, documents, desktop, pictures, or all.' },
          daysAgo: { type: 'INTEGER', description: 'Only files modified within this many days.' },
          limit: { type: 'INTEGER', description: 'Max results (default 10).' },
        },
      },
      async execute(args) {
        try {
          const folderArg = String(args?.folder || 'all').trim().toLowerCase()
          const roots =
            folderArg === 'all'
              ? ['downloads', 'documents', 'desktop', 'pictures'].map((f) => resolveSafeUserFolder(f))
              : [resolveSafeUserFolder(folderArg)]
          const allFiles = []
          for (const root of roots) {
            await walkFiles(root, 3, 0, allFiles)
          }

          const extFilter = args?.extension
            ? `.${String(args.extension).replace(/^\./, '').toLowerCase()}`
            : ''
          const words = String(args?.query || '')
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean)
          const cutoffMs =
            args?.daysAgo && Number(args.daysAgo) > 0
              ? Date.now() - Number(args.daysAgo) * 86_400_000
              : 0
          const limit = Math.max(1, Math.min(30, Number(args?.limit) || 10))

          const hits = allFiles
            .filter((f) => {
              if (extFilter && extname(f.name).toLowerCase() !== extFilter) return false
              if (cutoffMs && f.mtimeMs < cutoffMs) return false
              if (words.length) {
                const hay = f.name.toLowerCase()
                if (!words.every((w) => hay.includes(w))) return false
              }
              return true
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs)
            .slice(0, limit)

          if (!hits.length) return ok('No matching files found.')
          const lines = hits.map((f) => {
            const kb = Math.max(1, Math.round(f.size / 1024))
            const date = new Date(f.mtimeMs).toLocaleDateString()
            return `- ${f.name} (${kb} KB, ${date}) -> ${f.path}`
          })
          return ok(lines.join('\n'))
        } catch (e) {
          return err(`Could not search files: ${e.message}`)
        }
      },
    },

    {
      name: 'files_organize_downloads',
      requiresConfirmation: (args) => args?.dryRun === false,
      description:
        'Organize loose files in Downloads (or another user folder) into category subfolders ' +
        '(Documents, Images, Videos, Audio, Archives, Installers, Code, Other). ' +
        'Defaults to dryRun: true to preview; set dryRun: false (confirmed) to move files.',
      zodSchema: {
        folder: z.string().optional().describe('Target folder (default "downloads").'),
        dryRun: z.boolean().optional().describe('Preview without moving files (default true).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          folder: { type: 'STRING', description: 'Target folder (default "downloads").' },
          dryRun: { type: 'BOOLEAN', description: 'Preview without moving files (default true).' },
        },
      },
      async execute(args) {
        try {
          const dir = resolveSafeUserFolder(args?.folder || 'downloads')
          const dryRun = args?.dryRun !== false
          const entries = await readdir(dir, { withFileTypes: true })
          const plan = []
          for (const entry of entries) {
            if (!entry.isFile() || entry.name.startsWith('.') || entry.name.endsWith('.lnk')) continue
            const category = categorizeFileExtension(extname(entry.name))
            plan.push({ name: entry.name, category, from: join(dir, entry.name) })
          }
          if (!plan.length) return ok(`Nothing to organize in ${basename(dir)}.`)

          const counts = new Map()
          for (const item of plan) counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
          const summary = [...counts.entries()].map(([cat, n]) => `${n} ${cat}`).join(', ')

          if (dryRun) {
            return ok(
              `Preview for ${basename(dir)}: ${plan.length} files would be sorted into ${summary}. ` +
                'Ask if you want me to go ahead and move them.',
            )
          }

          let moved = 0
          for (const item of plan) {
            const destDir = join(dir, item.category)
            await mkdir(destDir, { recursive: true })
            const dest = await uniqueDestinationPath(destDir, item.name)
            await rename(item.from, dest)
            moved++
          }
          return ok(`Organized ${moved} files in ${basename(dir)} (${summary}).`)
        } catch (e) {
          return err(`Could not organize folder: ${e.message}`)
        }
      },
    },

    {
      name: 'files_rename_screenshots',
      requiresConfirmation: (args) => args?.dryRun === false,
      description:
        'Inspect generic screenshot files in Pictures/Screenshots (or Desktop/Downloads) using vision ' +
        'and rename them by what is inside them. Defaults to dryRun: true to preview; set dryRun: false to rename.',
      zodSchema: {
        folder: z.string().optional().describe('Folder to scan (default "screenshots").'),
        limit: z.number().int().min(1).max(20).optional().describe('Max screenshots to process per run (default 8).'),
        dryRun: z.boolean().optional().describe('Preview proposed names without renaming (default true).'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          folder: { type: 'STRING', description: 'Folder to scan (default "screenshots").' },
          limit: { type: 'INTEGER', description: 'Max screenshots per run (default 8).' },
          dryRun: { type: 'BOOLEAN', description: 'Preview without renaming (default true).' },
        },
      },
      async execute(args) {
        try {
          const dir = resolveSafeUserFolder(args?.folder || 'screenshots')
          const dryRun = args?.dryRun !== false
          const limit = Math.max(1, Math.min(20, Number(args?.limit) || 8))
          const entries = await readdir(dir, { withFileTypes: true })
          const candidates = entries
            .filter((e) => e.isFile() && isScreenshotFilename(e.name) && /\.(png|jpe?g|webp)$/i.test(e.name))
            .slice(0, limit)

          if (!candidates.length) {
            return ok(`No generic screenshots found in ${basename(dir)}.`)
          }
          if (!geminiKey()) {
            return err('GEMINI_API_KEY is required to inspect screenshot contents for renaming.')
          }

          const proposals = []
          for (const entry of candidates) {
            const full = join(dir, entry.name)
            const slug = await suggestScreenshotNameWithGemini(full)
            if (!slug) continue
            const ext = extname(entry.name).toLowerCase()
            proposals.push({ from: full, oldName: entry.name, newBase: `${slug}${ext}` })
          }

          if (!proposals.length) return ok('Could not generate descriptive names for those screenshots.')

          if (dryRun) {
            const lines = proposals.map((p) => `- ${p.oldName} -> ${p.newBase}`)
            return ok(`Proposed renames (${proposals.length}):\n${lines.join('\n')}`)
          }

          const renamed = []
          for (const p of proposals) {
            const dest = await uniqueDestinationPath(dir, p.newBase)
            await rename(p.from, dest)
            renamed.push(`${p.oldName} -> ${basename(dest)}`)
          }
          return ok(`Renamed ${renamed.length} screenshots:\n${renamed.join('\n')}`)
        } catch (e) {
          return err(`Could not rename screenshots: ${e.message}`)
        }
      },
    },

    // -- 3. Chrome Profile Switcher -----------------------------------------
    {
      name: 'chrome_profiles',
      requiresConfirmation: false,
      description:
        'List Google Chrome profiles from Local State or open Chrome (optionally at a URL) in a specific profile. ' +
        'If multiple profiles share a display name, returns them so you can ask which one.',
      zodSchema: {
        action: z.enum(['list', 'open']).describe('"list" profiles or "open" a profile.'),
        profile: z.string().optional().describe('Profile name, email, or directory for action="open".'),
        url: z.string().optional().describe('Optional http/https URL to open in that profile.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['list', 'open'], description: 'List profiles or open one.' },
          profile: { type: 'STRING', description: 'Profile name, email, or directory.' },
          url: { type: 'STRING', description: 'Optional http/https URL to open.' },
        },
        required: ['action'],
      },
      async execute(args) {
        try {
          const profiles = await readChromeProfiles()
          if (!profiles.length) return err('No Chrome profiles found in Local State.')

          if (args?.action === 'list') {
            const lines = profiles.map(
              (p) => `- ${p.name}${p.userName ? ` (${p.userName})` : ''} [${p.dir}]`,
            )
            return ok(lines.join('\n'))
          }

          const query = String(args?.profile || '').trim()
          if (!query) return err('Specify which Chrome profile to open.')

          const res = matchChromeProfile(profiles, query)
          if (res.status === 'none') {
            const avail = profiles.map((p) => p.name).join(', ')
            return err(`No Chrome profile matched "${query}". Available: ${avail}.`)
          }
          if (res.status === 'ambiguous') {
            const choices = res.matches
              .map((p) => `${p.name}${p.userName ? ` (${p.userName})` : ''} [${p.dir}]`)
              .join('; ')
            return ok(`Multiple Chrome profiles match "${query}": ${choices}. Ask the user which one to open.`)
          }

          const chosen = res.matches[0]
          launchChromeProfile(chosen.dir, args?.url ? String(args.url).trim() : '')
          return ok(
            args?.url
              ? `Opened ${args.url} in Chrome profile "${chosen.name}".`
              : `Opened Chrome in profile "${chosen.name}".`,
          )
        } catch (e) {
          return err(`Chrome profile error: ${e.message}`)
        }
      },
    },

    // -- 4. Custom Routines ("Macros by Voice") -----------------------------
    {
      name: 'routine_list',
      requiresConfirmation: false,
      description: 'List all saved voice routines/macros (e.g. study mode, gaming mode, chill mode).',
      zodSchema: {},
      jsonSchema: { type: 'OBJECT', properties: {} },
      async execute() {
        const routines = await loadRoutines()
        const entries = Object.values(routines)
        if (!entries.length) return ok('No routines saved yet.')
        const lines = entries.map(
          (r) => `- ${r.name}: ${r.description || `${r.steps?.length ?? 0} steps`}`,
        )
        return ok(lines.join('\n'))
      },
    },

    {
      name: 'routine_run',
      requiresConfirmation: false,
      description:
        'Run a saved multi-step voice routine by name (e.g. "study mode", "gaming mode", "chill mode").',
      zodSchema: {
        name: z.string().min(1).describe('Name of the routine to run.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Name of the routine to run.' },
        },
        required: ['name'],
      },
      async execute(args) {
        const q = String(args?.name || '').trim().toLowerCase()
        if (!q) return err('Specify a routine name to run.')
        const routines = await loadRoutines()
        const match =
          routines[q] ??
          Object.values(routines).find(
            (r) => r.name.toLowerCase() === q || r.name.toLowerCase().includes(q),
          )
        if (!match) {
          const names = Object.keys(routines).join(', ')
          return err(`No routine named "${q}". Available: ${names}.`)
        }

        const results = []
        for (const step of match.steps ?? []) {
          try {
            if (step.type === 'dnd') {
              const r = await sys.call('system_connectivity', {
                target: 'dnd',
                action: step.enabled === false ? 'off' : 'on',
              })
              results.push(r.text)
            } else if (step.type === 'night_light') {
              const r = await sys.call('system_display', {
                target: 'night_light',
                action: step.enabled === false ? 'off' : 'on',
              })
              results.push(r.text)
            } else if (step.type === 'brightness') {
              const r = await sys.call('system_display', {
                target: 'brightness',
                action: 'set',
                level: Number(step.level),
              })
              results.push(r.text)
            } else if (step.type === 'volume') {
              const r = await sys.call('system_volume', {
                action: 'set',
                level: Number(step.level),
              })
              results.push(r.text)
            } else if (step.type === 'audio_device') {
              const r = await sys.call('system_audio_device', {
                action: 'switch',
                device: String(step.device || ''),
              })
              results.push(r.text)
            } else if (step.type === 'media') {
              const r = await sys.call('system_media', {
                action: String(step.action || 'play_pause'),
              })
              results.push(r.text)
            } else if (step.type === 'open_app') {
              const opened = await launchStartAppByName(step.app)
              results.push(`Opened ${opened}.`)
            } else if (step.type === 'open_url') {
              const u = new URL(String(step.url || ''))
              if (u.protocol === 'http:' || u.protocol === 'https:') {
                spawn('cmd.exe', ['/c', 'start', '', u.href], {
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true,
                }).unref()
                results.push(`Opened ${u.hostname}.`)
              }
            } else if (step.type === 'chrome_profile') {
              const profiles = await readChromeProfiles()
              const hit = matchChromeProfile(profiles, step.profile)
              if (hit.status === 'matched') {
                launchChromeProfile(hit.matches[0].dir, step.url || '')
                results.push(`Opened Chrome (${hit.matches[0].name}).`)
              } else {
                results.push(`Skipped Chrome profile "${step.profile}" (ambiguous or missing).`)
              }
            }
          } catch (e) {
            results.push(`Step ${step.type} failed: ${e.message}`)
          }
        }
        return ok(`Ran ${match.name}: ${results.join(' ')}`)
      },
    },

    {
      name: 'routine_save',
      requiresConfirmation: false,
      description:
        'Create or update a custom voice routine. Steps support: dnd, night_light, brightness, volume, ' +
        'audio_device, media, open_app, open_url, chrome_profile.',
      zodSchema: {
        name: z.string().min(1).describe('Routine name, e.g. "deep work".'),
        description: z.string().optional().describe('Short summary of what the routine does.'),
        steps: z
          .array(
            z.object({
              type: z.enum([
                'dnd',
                'night_light',
                'brightness',
                'volume',
                'audio_device',
                'media',
                'open_app',
                'open_url',
                'chrome_profile',
              ]),
              enabled: z.boolean().optional(),
              level: z.number().optional(),
              device: z.string().optional(),
              action: z.string().optional(),
              app: z.string().optional(),
              url: z.string().optional(),
              profile: z.string().optional(),
            }),
          )
          .min(1),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Routine name, e.g. "deep work".' },
          description: { type: 'STRING', description: 'Short summary.' },
          steps: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                type: {
                  type: 'STRING',
                  enum: [
                    'dnd',
                    'night_light',
                    'brightness',
                    'volume',
                    'audio_device',
                    'media',
                    'open_app',
                    'open_url',
                    'chrome_profile',
                  ],
                },
                enabled: { type: 'BOOLEAN' },
                level: { type: 'NUMBER' },
                device: { type: 'STRING' },
                action: { type: 'STRING' },
                app: { type: 'STRING' },
                url: { type: 'STRING' },
                profile: { type: 'STRING' },
              },
              required: ['type'],
            },
          },
        },
        required: ['name', 'steps'],
      },
      async execute(args) {
        const key = String(args?.name || '').trim().toLowerCase()
        if (!key) return err('Provide a routine name.')
        const routines = await loadRoutines()
        routines[key] = {
          name: key,
          description: String(args?.description || `${args.steps.length} step routine`),
          steps: args.steps,
        }
        await saveRoutines(routines)
        return ok(`Saved routine "${key}" with ${args.steps.length} steps.`)
      },
    },

    {
      name: 'routine_delete',
      requiresConfirmation: true,
      description: 'Delete a saved custom voice routine. Requires user confirmation.',
      zodSchema: {
        name: z.string().min(1).describe('Routine name to delete.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Routine name to delete.' },
        },
        required: ['name'],
      },
      async execute(args) {
        const key = String(args?.name || '').trim().toLowerCase()
        const routines = await loadRoutines()
        if (!routines[key]) return err(`No routine named "${key}".`)
        delete routines[key]
        await saveRoutines(routines)
        return ok(`Deleted routine "${key}".`)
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
      if (!spec) return err(`Unknown friction tool "${name}".`)
      return spec.execute(args ?? {})
    },
  }
}

/** Claude Agent SDK in-process MCP server (`mcp__jarvis_friction__*`). */
export function frictionServer() {
  const toolkit = createFrictionToolkit()
  return createSdkMcpServer({
    name: 'jarvis_friction',
    version: '1.0.0',
    instructions:
      'Everyday friction killers: clipboard copilot (read, write/paste, history, save notes), ' +
      'smart file hygiene (find files, organize Downloads, vision-rename screenshots), ' +
      'Chrome profile switcher, and custom voice routines.',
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
