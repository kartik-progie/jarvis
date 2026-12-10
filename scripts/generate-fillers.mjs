/**
 * Pre-generate all 61 staged filler lines as local MP3 files under
 * `public/audio/fillers/` using Rika's configured Edge Neural voice.
 *
 * Run once (or with `--force` after changing JARVIS_TTS_VOICE):
 *   node scripts/generate-fillers.mjs
 */

import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSavedSettings } from '../bridge/env.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT_DIR = join(ROOT, 'public', 'audio', 'fillers')
const FILLERS_SRC = join(ROOT, 'src', 'lib', 'fillers.ts')

const { env } = withSavedSettings()
const VOICE = env.JARVIS_TTS_VOICE?.trim() || 'en-US-AriaNeural'
const FORCE = process.argv.includes('--force')

/** Parse `{ id: 'f01', stage: 1, text: '...' }` entries from src/lib/fillers.ts. */
function loadLines() {
  const src = readFileSync(FILLERS_SRC, 'utf8')
  const re = /\{\s*id:\s*'([^']+)',\s*stage:\s*\d+,\s*text:\s*(?:'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)")\s*\}/g
  const lines = []
  let m
  while ((m = re.exec(src)) !== null) {
    const text = (m[2] ?? m[3] ?? '').replace(/\\'/g, "'").replace(/\\"/g, '"')
    lines.push({ id: m[1], text })
  }
  return lines
}

async function synthesiseOne(id, text, outFile) {
  const tts = new MsEdgeTTS()
  try {
    await tts.setMetadata(VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
    const { audioStream } = tts.toStream(text)
    const chunks = []
    for await (const chunk of audioStream) {
      chunks.push(Buffer.from(chunk))
    }
    const buf = Buffer.concat(chunks)
    if (buf.length < 200) throw new Error(`Empty audio (${buf.length} bytes) for ${id}`)
    writeFileSync(outFile, buf)
    return buf.length
  } finally {
    try {
      tts.close()
    } catch {
      /* ignore */
    }
  }
}

mkdirSync(OUT_DIR, { recursive: true })
const lines = loadLines()
if (!lines.length) {
  console.error('[fillers] No filler lines found in src/lib/fillers.ts')
  process.exit(1)
}

console.log(`[fillers] Generating ${lines.length} clips with voice "${VOICE}" -> ${OUT_DIR}`)

const CONCURRENCY = 4
let nextIdx = 0
let generated = 0
let skipped = 0
let failed = 0

async function worker() {
  while (nextIdx < lines.length) {
    const item = lines[nextIdx++]
    const outFile = join(OUT_DIR, `${item.id}.mp3`)
    if (!FORCE && existsSync(outFile) && statSync(outFile).size > 200) {
      skipped++
      continue
    }
    try {
      await synthesiseOne(item.id, item.text, outFile)
      generated++
    } catch {
      // Retry once on transient socket hiccup.
      try {
        await synthesiseOne(item.id, item.text, outFile)
        generated++
      } catch (err2) {
        failed++
        console.error(`[fillers] FAILED ${item.id} ("${item.text}"):`, err2?.message ?? err2)
      }
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))
console.log(`[fillers] Done: ${generated} generated, ${skipped} already present, ${failed} failed.`)
if (failed > 0) process.exit(1)
