/**
 * Staged filler speech for Rika.
 *
 * Keeps Rika feeling awake and natural during waits up to a full minute
 * without ever leaving more than ~3 seconds of dead air or repeating a line.
 *
 * Each line has a stable id (`f01`..`f61`) mapped to a pre-generated MP3 in
 * `/audio/fillers/<id>.mp3` so playback starts in 0ms with zero TTS latency
 * and can be cut off instantaneously the moment the real answer arrives.
 */

export type FillerLine = {
  id: string
  text: string
  stage: 1 | 2 | 3 | 4 | 5 | 6
}

export const FILLER_LINES: readonly FillerLine[] = [
  // Stage 1: Starting (first 0–5 seconds)
  { id: 'f01', stage: 1, text: 'On it.' },
  { id: 'f02', stage: 1, text: 'Give me a second.' },
  { id: 'f03', stage: 1, text: 'Okay, looking.' },
  { id: 'f04', stage: 1, text: 'Let me check.' },
  { id: 'f05', stage: 1, text: 'One sec.' },
  { id: 'f06', stage: 1, text: 'Right, on it.' },
  { id: 'f07', stage: 1, text: 'Hang on.' },
  { id: 'f08', stage: 1, text: 'Checking now.' },
  { id: 'f09', stage: 1, text: 'Okay, give me a moment.' },
  { id: 'f10', stage: 1, text: 'Let me see.' },

  // Stage 2: Tool-specific (match the tool Rika is using)
  { id: 'f11', stage: 2, text: 'Searching the web now.' },
  { id: 'f12', stage: 2, text: 'Pulling that up.' },
  { id: 'f13', stage: 2, text: 'Opening it now.' },
  { id: 'f14', stage: 2, text: 'Checking your files.' },
  { id: 'f15', stage: 2, text: 'Looking at your calendar.' },
  { id: 'f16', stage: 2, text: 'Reading through this.' },
  { id: 'f17', stage: 2, text: 'Digging through it.' },
  { id: 'f18', stage: 2, text: 'Going through the results.' },
  { id: 'f19', stage: 2, text: 'Scanning a few pages.' },
  { id: 'f20', stage: 2, text: 'Finding the right one.' },
  { id: 'f21', stage: 2, text: 'Checking your messages.' },
  { id: 'f22', stage: 2, text: 'Looking that up.' },

  // Stage 3: Still working (about 10–30 seconds)
  { id: 'f23', stage: 3, text: 'Still on it.' },
  { id: 'f24', stage: 3, text: 'Still here, still looking.' },
  { id: 'f25', stage: 3, text: 'Getting there.' },
  { id: 'f26', stage: 3, text: 'Bit more digging.' },
  { id: 'f27', stage: 3, text: "This one's taking a moment." },
  { id: 'f28', stage: 3, text: 'A few more pages.' },
  { id: 'f29', stage: 3, text: 'Nearly have it.' },
  { id: 'f30', stage: 3, text: 'Sorting through it now.' },
  { id: 'f31', stage: 3, text: 'Hmm, interesting.' },
  { id: 'f32', stage: 3, text: 'Okay, this looks useful.' },
  { id: 'f33', stage: 3, text: 'Checking one more thing.' },
  { id: 'f34', stage: 3, text: 'Cross-checking this.' },
  { id: 'f35', stage: 3, text: "Making sure it's right." },
  { id: 'f36', stage: 3, text: 'Narrowing it down.' },

  // Stage 4: Long wait (about 30–60 seconds, light wit)
  { id: 'f37', stage: 4, text: 'Still here, promise.' },
  { id: 'f38', stage: 4, text: 'Not asleep, just thorough.' },
  { id: 'f39', stage: 4, text: "The internet's being slow today." },
  { id: 'f40', stage: 4, text: 'Bear with me.' },
  { id: 'f41', stage: 4, text: 'Worth the wait, I think.' },
  { id: 'f42', stage: 4, text: 'Almost there, honestly.' },
  { id: 'f43', stage: 4, text: 'Slow site. Give me a moment.' },
  { id: 'f44', stage: 4, text: 'Waiting on a reply.' },
  { id: 'f45', stage: 4, text: "Still working, don't worry." },
  { id: 'f46', stage: 4, text: "Taking longer than I'd like." },
  { id: 'f47', stage: 4, text: 'This site is testing my patience.' },
  { id: 'f48', stage: 4, text: 'Okay, nearly done.' },
  { id: 'f49', stage: 4, text: 'Pulling it all together.' },
  { id: 'f50', stage: 4, text: 'Last bit now.' },

  // Stage 5: Wrapping up (just before the answer)
  { id: 'f51', stage: 5, text: 'Got it.' },
  { id: 'f52', stage: 5, text: "Okay, here's what I found." },
  { id: 'f53', stage: 5, text: 'Right, found it.' },
  { id: 'f54', stage: 5, text: 'Done. Here you go.' },
  { id: 'f55', stage: 5, text: 'Okay, listen to this.' },

  // Stage 6: Serious mode (calm, zero jokes)
  { id: 'f56', stage: 6, text: 'Working on it.' },
  { id: 'f57', stage: 6, text: 'Still checking.' },
  { id: 'f58', stage: 6, text: 'Nearly there.' },
  { id: 'f59', stage: 6, text: 'Stay with me.' },
  { id: 'f60', stage: 6, text: 'Almost done.' },
  { id: 'f61', stage: 6, text: 'Just a few more seconds.' },
] as const

export const fillerClipUrl = (line: FillerLine): string => `/audio/fillers/${line.id}.mp3`

const byId = new Map<string, FillerLine>(FILLER_LINES.map((l) => [l.id, l]))
const byStage = (stage: FillerLine['stage']) => FILLER_LINES.filter((l) => l.stage === stage)

const STAGE_1 = byStage(1)
const STAGE_2 = byStage(2)
const STAGE_3 = byStage(3)
const STAGE_4 = byStage(4)
const STAGE_5 = byStage(5)
const STAGE_6 = byStage(6)

/** Map tool names (raw `mcp__server__tool` or prettified `server · tool`) to Stage 2 IDs. */
function stage2IdsForTool(toolName: string | null): string[] {
  if (!toolName) return ['f12', 'f17', 'f22', 'f16']
  const t = toolName.toLowerCase()
  if (/search|exa|serper|serpapi|perplexity|tavily|websearch|webfetch/.test(t)) {
    return ['f11', 'f18', 'f19', 'f22']
  }
  if (/chrome|browser|playwright|puppeteer|open_url|navigate/.test(t)) {
    return ['f13', 'f19', 'f16', 'f12']
  }
  if (/open_app|apps/.test(t)) {
    return ['f13', 'f12', 'f20']
  }
  if (/file|read|grep|glob|screen|screenshot|disk/.test(t)) {
    return ['f14', 'f20', 'f16', 'f17']
  }
  if (/calendar|diary|meeting|event/.test(t)) {
    return ['f15', 'f12', 'f22']
  }
  if (/mail|gmail|outlook|whatsapp|message|chat|slack|telegram/.test(t)) {
    return ['f21', 'f16', 'f12']
  }
  if (/system_|telemetry|volume|display|connectivity|bluetooth|power|media/.test(t)) {
    return ['f12', 'f17', 'f22']
  }
  return ['f12', 'f17', 'f22', 'f16', 'f18']
}

/** Pick a random unused line from `pool`. Returns null if every line in `pool` was already used. */
function pickUnused(pool: FillerLine[], used: Set<string>): FillerLine | null {
  const fresh = pool.filter((l) => !used.has(l.id))
  if (!fresh.length) return null
  const chosen = fresh[Math.floor(Math.random() * fresh.length)]
  used.add(chosen.id)
  return chosen
}

/**
 * Detect whether a user message toggles or triggers serious/calm mode.
 * Returns `true` to enter serious mode, `false` to exit, or `null` for no change.
 */
export function detectSeriousModeToggle(text: string): boolean | null {
  const s = text.toLowerCase()
  if (/\b(exit|leave|off|stop)\s+(serious|calm)\s+mode\b|\b(normal|casual|fun)\s+mode\b/.test(s)) {
    return false
  }
  if (/\b(serious|calm|focus)\s+mode\b/.test(s)) {
    return true
  }
  return null
}

/** Heuristic for one-turn stress/urgency so Rika skips jokes automatically. */
export function soundsStressed(text: string): boolean {
  return /\b(urgent|asap|hurry|quick|stressed|panic|panicking|freaking out|deadline|broken|crash|crashed|emergency|not working|help me fast)\b/i.test(
    text,
  )
}

export type FillerSession = {
  /** Pick the next never-repeated line for the current elapsed wait time (ms). */
  next: (elapsedMs: number, activeTool: string | null) => FillerLine | null
  /** Pick a Stage 5 wrap-up line right before the answer arrives. */
  wrapUp: () => FillerLine | null
}

/**
 * Stateful per-turn progression through Stages 1 -> 2 -> 3 -> 4 (or Stage 6 in serious mode).
 * Guarantees no line is ever repeated within a wait.
 */
export function createFillerSession(seriousMode = false): FillerSession {
  const used = new Set<string>()
  let step = 0

  return {
    next(elapsedMs: number, activeTool: string | null): FillerLine | null {
      step++
      if (seriousMode) {
        return pickUnused(STAGE_6, used)
      }

      // Stage 1: first beat (0–5s)
      if (step === 1 && elapsedMs < 5000) {
        return pickUnused(STAGE_1, used)
      }

      // Stage 2: tool-matched lines (3–10s)
      if (elapsedMs < 10_000) {
        const preferred = stage2IdsForTool(activeTool)
          .map((id) => byId.get(id))
          .filter((l): l is FillerLine => Boolean(l))
        return (
          pickUnused(preferred, used) ??
          pickUnused(STAGE_2, used) ??
          pickUnused(STAGE_1, used)
        )
      }

      // Stage 3: still working (10–30s)
      if (elapsedMs < 30_000) {
        return pickUnused(STAGE_3, used) ?? pickUnused(STAGE_2, used)
      }

      // Stage 4: long wait (30–60s+, light wit)
      return pickUnused(STAGE_4, used) ?? pickUnused(STAGE_3, used)
    },

    wrapUp(): FillerLine | null {
      if (seriousMode) return null
      return pickUnused(STAGE_5, used)
    },
  }
}

// ---------------------------------------------------------------------------
// Legacy / one-shot helpers (boot intro, wake attention, acknowledge)
// ---------------------------------------------------------------------------

const ACKNOWLEDGE = ['Got it.', 'Noted.', 'Okay, done.', 'Fair enough.', 'Makes sense.']

const BOOT_INTROS = [
  "Oh, you're back. I was just starting to enjoy the quiet. What are we breaking today?",
  "Rika here. Let's begin.",
]

const BOOT_INTRO_KEY = 'rika.bootIntroIdx'

export function bootIntro(): string {
  let idx = 0
  try {
    idx = Number(localStorage.getItem(BOOT_INTRO_KEY) ?? '0') % BOOT_INTROS.length
    localStorage.setItem(BOOT_INTRO_KEY, String((idx + 1) % BOOT_INTROS.length))
  } catch {
    idx = Math.floor(Math.random() * BOOT_INTROS.length)
  }
  return BOOT_INTROS[idx] ?? BOOT_INTROS[0]
}

const ATTENTION = ['Mm, yes?', "I'm listening.", "Go on, I'm here.", "What's up?"]

function makePicker(pool: string[]) {
  let last = -1
  return () => {
    if (pool.length < 2) return pool[0] ?? ''
    let i = last
    while (i === last) i = Math.floor(Math.random() * pool.length)
    last = i
    return pool[i]
  }
}

export const working = makePicker(STAGE_1.map((l) => l.text))
export const acknowledge = makePicker(ACKNOWLEDGE)
export const attention = makePicker(ATTENTION)

export function forTool(toolName: string): string {
  const ids = stage2IdsForTool(toolName)
  const id = ids[Math.floor(Math.random() * ids.length)]
  return byId.get(id)?.text ?? working()
}
