import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

/**
 * JARVIS's view of the desktop.
 *
 * `look` is the camera; this is the screen. They are different things and the
 * model needs to be told so, because the only screenshot it had before was the
 * automated browser's — a separate Brave with its own empty profile, which is
 * exactly why "take a screenshot" came back as a blank page.
 *
 * This runs in the bridge, not the page: the bridge is a plain process in the
 * user's own session, so it can read the real display, and there is no
 * permission prompt to answer in a window nobody can see.
 *
 * Windows only for now. The capture is a few lines of .NET driven through
 * PowerShell, so it needs no native module and nothing extra to install.
 */

/** Longest edge sent to the model. Bigger costs tokens without helping it read. */
const MAX_EDGE = 1600

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Name Dpi -Namespace Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][Native.Dpi]::SetProcessDPIAware()
$all = $env:JARVIS_SHOT_ALL -eq '1'
$b = if ($all) { [System.Windows.Forms.SystemInformation]::VirtualScreen } else { [System.Windows.Forms.Screen]::PrimaryScreen.Bounds }
$full = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($full)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $full.Size)
$g.Dispose()
$max = [int]$env:JARVIS_SHOT_EDGE
$scale = [Math]::Min(1.0, $max / [Math]::Max($b.Width, $b.Height))
$out = $full
if ($scale -lt 1.0) {
  $w = [int]($b.Width * $scale); $h = [int]($b.Height * $scale)
  $out = New-Object System.Drawing.Bitmap $w, $h
  $g2 = [System.Drawing.Graphics]::FromImage($out)
  $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g2.DrawImage($full, 0, 0, $w, $h)
  $g2.Dispose()
}
$fmt = if ($env:JARVIS_SHOT_FILE -like '*.png') { [System.Drawing.Imaging.ImageFormat]::Png } else { [System.Drawing.Imaging.ImageFormat]::Jpeg }
$out.Save($env:JARVIS_SHOT_FILE, $fmt)
Write-Output ("{0}x{1}" -f $b.Width, $b.Height)
`

function capture({ file, all, edge }) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Screen capture is only built for Windows so far.'))
      return
    }
    // -EncodedCommand takes UTF-16LE base64, which sidesteps every quoting trap.
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: 20_000,
        env: {
          ...process.env,
          JARVIS_SHOT_FILE: file,
          JARVIS_SHOT_ALL: all ? '1' : '0',
          JARVIS_SHOT_EDGE: String(edge),
        },
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim().split('\n')[0]))
        else resolve(stdout.trim())
      },
    )
  })
}

const LOOK = `Look at the user's screen right now.

Captures the real desktop and returns it as an image you can see. Use it when
they ask what is on their screen, to read something, to help with whatever they
have open, or to explain what they are looking at: "what's on my screen",
"explain this", "read this error", "what am I looking at".

This is the screen, not the camera (that is \`look\`) and not the automated
browser (its screenshot is a separate window and is usually blank). For anything
about what the user can see on their own monitor, use this one.

It captures only on request. Do not take one speculatively — a screen can hold
private things. Say what you see in a sentence or two, as speech, and do not
read out file paths or long text unless asked.`

const SHOT = `Take a screenshot of the user's screen and save it as a file.

Use it when they ask you to "take a screenshot", "save my screen" or similar.
It saves a PNG in their Pictures\\JARVIS folder and returns where. You also get
to see the picture, so you can say what it shows. Tell them it is saved; do not
read the file path aloud unless they ask.`

/** @param {{ keepDir?: string }} [opts] */
export function screenServer(opts = {}) {
  const dir = opts.keepDir ?? join(homedir(), 'Pictures', 'JARVIS')

  const allSchema = z
    .union([z.boolean(), z.string()])
    .optional()
    .catch(undefined)
    .describe('true to capture every monitor as one picture. Default: main monitor only.')

  const fail = (err) => ({
    isError: true,
    content: [
      {
        type: 'text',
        text: `Could not capture the screen: ${err?.message ?? err}. Say so in one sentence.`,
      },
    ],
  })

  return createSdkMcpServer({
    name: 'jarvis_screen',
    version: '1.0.0',
    instructions:
      "The user's own desktop. Use it when they ask about, or to save, what is on their screen.",
    alwaysLoad: true,
    tools: [
      tool('see', LOOK, { all: allSchema }, async (args) => {
        const file = join(tmpdir(), `jarvis-screen-${process.pid}-${Date.now()}.jpg`)
        try {
          const size = await capture({
            file,
            all: args.all === true || args.all === 'true',
            edge: MAX_EDGE,
          })
          const data = readFileSync(file).toString('base64')
          return {
            content: [
              { type: 'text', text: `The user's screen (${size}):` },
              { type: 'image', data, mimeType: 'image/jpeg' },
            ],
          }
        } catch (err) {
          return fail(err)
        } finally {
          rmSync(file, { force: true })
        }
      }),
      tool(
        'open_screenshots',
        'Open the folder where screenshots are saved, in File Explorer. Use it when ' +
          'the user asks to open, show or go to their screenshots folder.',
        {},
        async () => {
          try {
            mkdirSync(dir, { recursive: true })
            // Detached, and no shell: explorer.exe gets the path as an argument.
            spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref()
            return { content: [{ type: 'text', text: 'Opened the screenshots folder.' }] }
          } catch (err) {
            return fail(err)
          }
        },
      ),
      tool('screenshot', SHOT, { all: allSchema }, async (args) => {
        try {
          mkdirSync(dir, { recursive: true })
          const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
          const file = join(dir, `screenshot-${stamp}.png`)
          const size = await capture({
            file,
            all: args.all === true || args.all === 'true',
            // Full resolution for the saved file, not the model's reduced copy.
            edge: 100_000,
          })
          // The model gets a smaller JPEG of the same moment.
          const preview = join(tmpdir(), `jarvis-screen-${process.pid}-${Date.now()}.jpg`)
          try {
            await capture({ file: preview, all: args.all === true || args.all === 'true', edge: MAX_EDGE })
            const data = readFileSync(preview).toString('base64')
            return {
              content: [
                { type: 'text', text: `Saved a ${size} screenshot to ${file}. What it shows:` },
                { type: 'image', data, mimeType: 'image/jpeg' },
              ],
            }
          } finally {
            rmSync(preview, { force: true })
          }
        } catch (err) {
          return fail(err)
        }
      }),
    ],
  })
}
