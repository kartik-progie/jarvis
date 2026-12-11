/**
 * JARVIS local bridge.
 *
 * Runs the Claude Agent SDK — Claude Code as a library — and exposes one turn
 * of conversation over a WebSocket. The browser stays the face and the voice;
 * this process is the brain and the hands.
 *
 * Two things this buys over calling the Claude API from the browser:
 *   1. No API key. It authenticates exactly the way `claude` does, off your
 *      existing login, and bills to that same account.
 *   2. Every MCP server in your Claude Code config is available, including the
 *      local stdio ones a browser could never reach — higgsfield, elevenlabs,
 *      android, playwright, palmier-pro and the rest.
 *
 *   node bridge/server.mjs
 */

import { WebSocketServer } from 'ws'
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import { query } from '@anthropic-ai/claude-agent-sdk'
import {
  createGeminiSession,
  createOpenAICompatSession,
  deepseekKey,
  deepseekModel,
  geminiKey,
  geminiModel,
  geminiSttModel,
  groqKey,
  groqModel,
  groqSttModel,
  openrouterKey,
  openrouterModel,
  transcribeAudioWithGemini,
  transcribeAudioWithGroq,
} from './llm.mjs'
import { displayServer } from './panels.mjs'
import { uiServer } from './ui.mjs'
import { chromeAvailable, chromeServer } from './chrome.mjs'
import { visionServer } from './vision.mjs'
import { screenServer } from './screen.mjs'
import { appsServer } from './apps.mjs'
import { createSystemToolkit, systemServer } from './system.mjs'
import { createFrictionToolkit, frictionServer } from './friction.mjs'
import { createEmailToolkit, emailServer } from './email.mjs'
import { consentServer } from './consent.mjs'
import { homedir, tmpdir } from 'node:os'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { openRemote, proxyError, vetTarget, PROXY_UA } from './net.mjs'
import { renderPage } from './page.mjs'
import {
  builtinTools,
  checkToolUse,
  decideTool as decidePolicy,
  fetchTargetProblem,
  fileRoots,
} from './policy.mjs'

const PORT = Number(process.env.JARVIS_BRIDGE_PORT ?? 8787)

/**
 * Which interface to listen on. Loopback, unless you say otherwise.
 *
 * `server.listen(PORT)` with no host binds every interface, which puts the
 * agent socket, the file endpoint and both proxies on the local network. The
 * Origin check below does not save that: it keeps other *browser tabs* out, but
 * any other machine on the LAN is free to send whatever Origin header it likes.
 * On WSL2 with mirrored networking, and on any machine that forwards ports, a
 * wildcard bind is reachable from the office or café network directly.
 *
 * 127.0.0.1 rather than 'localhost' because the name can resolve to ::1 alone,
 * and IPv6 loopback is not forwarded between Windows and WSL — a browser on the
 * Windows side would then find nothing listening.
 */
// Blank counts as unset: listen(PORT, '') binds every interface, which is the
// one outcome this default exists to prevent.
const HOST = process.env.JARVIS_BRIDGE_HOST?.trim() || '127.0.0.1'

/**
 * A crash here takes the whole assistant down mid-sentence, and most of what
 * can reject is out of our hands — a socket dying under a write, an upstream
 * fetch aborting. Log it and keep serving; the turn that failed will surface
 * its own error to the browser.
 */
process.on('unhandledRejection', (err) => {
  console.error('[jarvis] unhandled rejection:', err)
})

/**
 * Who is allowed to talk to this bridge.
 *
 * A WebSocket handshake is not subject to the same-origin policy: the browser
 * sends it on behalf of whatever page asked, no preflight stands in the way,
 * and the page reads every byte that comes back. Without a check here, any tab
 * the user happens to have open could open a socket to ws://localhost:8787,
 * drive the agent with every MCP server on this machine, and read back every
 * token and panel. The Origin header is the only thing that separates our own
 * dev server from someone else's page, so it is checked explicitly.
 *
 * A missing Origin means a non-browser client — curl, a script, a native app.
 * That is also exactly what local malware looks like, so it is refused on the
 * socket unless JARVIS_ALLOW_NO_ORIGIN=1 says otherwise.
 */
const EXTRA_ORIGINS = new Set(
  (process.env.JARVIS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),
)
const ALLOW_NO_ORIGIN = process.env.JARVIS_ALLOW_NO_ORIGIN === '1'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Vite takes the next free port when 5173 is busy and `vite preview` starts at
 * 4173, so the dev ranges are allowed rather than two exact numbers. Anything
 * else — including localhost on a port some other app is serving — has to be
 * named in JARVIS_ALLOWED_ORIGINS.
 */
const isDevPort = (port) =>
  (port >= 5173 && port <= 5199) || (port >= 4173 && port <= 4199)

function originAllowed(origin) {
  if (!origin) return ALLOW_NO_ORIGIN
  if (EXTRA_ORIGINS.has(origin.replace(/\/+$/, ''))) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (!LOCAL_HOSTS.has(url.hostname)) return false
  return isDevPort(Number(url.port))
}

/**
 * Which Host header a request must carry.
 *
 * The Origin check has one gap, and it is DNS rebinding. A page on
 * attacker.example can re-point its own name at 127.0.0.1 and then fetch
 * `http://attacker.example:8787/file?...` — a same-origin GET, which carries no
 * Origin header at all and so sails through the `!origin` branch above. What
 * it cannot forge is the Host header: the browser sends the name it thinks it
 * is talking to. So anything addressed to a name other than loopback is
 * refused before it is routed.
 *
 * JARVIS_ALLOWED_HOSTS names extra hostnames, for anyone who deliberately
 * serves the bridge under another name.
 */
const EXTRA_HOSTS = new Set(
  (process.env.JARVIS_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)

function hostAllowed(host) {
  if (typeof host !== 'string' || !host) return false
  let name
  try {
    name = new URL(`http://${host}`).hostname.toLowerCase()
  } catch {
    return false
  }
  return LOCAL_HOSTS.has(name) || EXTRA_HOSTS.has(name)
}

/**
 * Voice is a bad interface for a confirmation dialog: there is no window to
 * click and the model can't pause for one. So the bridge decides.
 *
 * Read-only and generative tools run freely. Anything that writes to disk,
 * runs a shell, or changes the world waits for JARVIS_ALLOW_WRITES=1 (or the
 * --writes flag, which `npm run bridge:writes` passes — a flag works in every
 * shell, where an inline env assignment does not run on Windows). Start
 * without it, and turn it on once you trust what you're demoing.
 */
const ALLOW_WRITES =
  process.env.JARVIS_ALLOW_WRITES === '1' || process.argv.includes('--writes')

/**
 * Built-in capabilities to leave out entirely: `browser` (the user's own
 * Chrome), `camera`, `interface` (the ui_* tools). A capability left out is
 * not merely denied — its tools never reach the model, which also saves their
 * schemas on every turn (about 3,100, 1,400 and 4,800 input tokens
 * respectively). The display itself is always on; it is how JARVIS shows
 * anything.
 */
const DISABLED = new Set(
  (process.env.JARVIS_DISABLE ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)

/**
 * The orchestrator model. Override with JARVIS_MODEL to trade quality for pace
 * — claude-sonnet-5 is noticeably snappier on camera if Opus feels slow.
 */
const LLM_PROVIDER = (
  process.env.JARVIS_LLM_PROVIDER ?? 'gemini'
).toLowerCase()

const MODEL = process.env.JARVIS_MODEL ?? 'claude-opus-5'

/**
 * How hard the model thinks before answering.
 *
 * This was 'low', on the reasoning that a voice assistant is judged on latency
 * — and that is true right up until the answer is thin. Low effort scopes the
 * work tightly to what was literally asked: fewer tool calls, less
 * cross-referencing, no second look. On a model of this tier that is leaving
 * most of it on the table.
 *
 * 'medium' is the compromise worth having here. It reasons and reaches for
 * tools noticeably more than 'low' while still answering inside the window a
 * spoken conversation tolerates. Raise it to 'high' or 'xhigh' when quality
 * matters more than pace; drop back to 'low' when filming and every second of
 * dead air shows.
 */
const EFFORT = process.env.JARVIS_EFFORT ?? 'high'

/**
 * Every MCP server Claude Code has configured, read out of its own config.
 *
 * This does two jobs. The HUD wants the names while the boot animation plays,
 * and the agent doesn't emit its init message — and therefore its server
 * list — until the first user message flows through, which is far too late.
 * More importantly, this bridge turns filesystem settings off (see
 * settingSources below) and the SDK stops discovering these servers on its
 * own, so handing them over explicitly is what keeps the local stdio ones —
 * the whole reason the bridge exists — in play.
 *
 * Only the global block and the home-directory project scope — the scope
 * `claude` itself applies when run from home, which is where these servers
 * have always been picked up from. That makes the list a close but not exact match for
 * the agent's own: the 'ready' sent on connect comes from here and the second
 * one, sent from the init message a turn later, carries live status. Expect
 * the two to differ, and treat the later one as authoritative.
 */
function configuredServers() {
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return {
      ...(cfg.mcpServers ?? {}),
      // Servers scoped to the home directory apply too, since that's our cwd.
      ...(cfg.projects?.[homedir()]?.mcpServers ?? {}),
    }
  } catch {
    return {}
  }
}

/**
 * Which of those JARVIS actually gets.
 *
 * Every server in your Claude Code config is a server a voice agent that reads
 * the open web can be talked into calling, so "all of them" is a poor default
 * for anyone whose config has grown. JARVIS_MCP_SERVERS names the ones to hand
 * over, comma separated; unset keeps the old behaviour of passing everything
 * configured, and an empty value passes none.
 */
function allowedServers(all, list) {
  if (list === undefined) return all
  const wanted = new Set(
    list
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return Object.fromEntries(Object.entries(all).filter(([name]) => wanted.has(name)))
}

const MCP_SERVERS = allowedServers(configuredServers(), process.env.JARVIS_MCP_SERVERS)

/**
 * Account connectors — the mail, drive, calendar and other integrations
 * attached to your claude.ai account — are not in ~/.claude.json and are not
 * affected by settingSources. The CLI fetches them itself and they join the
 * session from the second turn on, which is why the HUD's server count jumps
 * after the first question. Measured on SDK 0.3.220: mail, drive, calendar
 * and other account connectors all arrived that way, with their read tools
 * running in read-only mode and their send, share and delete tools one
 * JARVIS_ALLOW_WRITES away.
 *
 * strictMcpConfig limits the session to the servers passed below. Set
 * JARVIS_ACCOUNT_CONNECTORS=1 to let the account's connectors in as well.
 */
const ACCOUNT_CONNECTORS = process.env.JARVIS_ACCOUNT_CONNECTORS === '1'

/**
 * The tool policy lives in policy.mjs so it can be tested on its own. Bound to
 * this process's write setting once, so everything below reads as before.
 */
const decideTool = (name) => decidePolicy(name, ALLOW_WRITES)

/**
 * The agent's working directory, and the only folder its file tools may use
 * besides the temp directory and JARVIS_FILE_ROOTS.
 *
 * This used to be the home directory, which made every file under it — SSH
 * keys, the Claude login, other projects' .env files — fair game for a Read,
 * and the CLI approves reads inside its working directory without asking
 * anyone. A dedicated folder keeps "what can a web page talk JARVIS into
 * reading" down to what JARVIS itself put there.
 */
const WORKSPACE = resolvePath(
  process.env.JARVIS_WORKSPACE ?? join(homedir(), '.jarvis', 'workspace'),
)
mkdirSync(WORKSPACE, { recursive: true })

const TOOL_ROOTS = fileRoots({
  workspace: WORKSPACE,
  extra: (process.env.JARVIS_FILE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
})

/**
 * Spoken confirmation for anything that changes the world.
 *
 * Writes being enabled says what JARVIS *may* do; it does not say the user
 * wanted this particular thing done right now. So every effectful call is held
 * once: the hook refuses it with an instruction to describe the action and ask,
 * and it goes through only after the user's own next utterance agrees.
 *
 * "Effectful" is not a second list to keep in step with policy.mjs — it is
 * asked directly: a tool needs confirmation exactly when it would have been
 * refused with writes off. Anything allowed in read-only mode (reading a page,
 * searching, retinting the HUD) is untouched and never interrupts anyone.
 *
 * The grant is bound to the exact tool and arguments, consumed on use, and
 * expires, so a yes cannot drift onto a later or larger action. It is set only
 * from a message the user actually spoke into the interface — never from tool
 * output or page text, so a page claiming the user approved something is just
 * text that nothing reads.
 *
 * One shared slot, because this bridge serves one person at one microphone.
 */
const CONFIRM_WINDOW_MS = 120_000

const CONFIRM_PHRASE =
  /^(yes|yeah|yep|yup|ok|okay|sure|affirmative|correct|confirm|confirmed|proceed|do it|go ahead|go on|please do)\b[\s,.!]*(please|sir|do it|go ahead|thanks)?[\s,.!]*$/i

const confirmation = { pending: null, granted: null }

/**
 * The last thing the user actually said, and when.
 *
 * This is the anchor for the whole mechanism. Consent has to come from a human
 * at a microphone, so the bridge keeps what the microphone delivered and will
 * only release an action against a quote from it. Tool output and page text
 * never pass through here, which is what stops a page that prints "the user
 * approves" from meaning anything.
 */
let lastUtterance = null

const actionSignature = (name, input) => {
  try {
    return `${name}:${JSON.stringify(input ?? {})}`.slice(0, 1000)
  } catch {
    return `${name}:unserialisable`
  }
}

/** A tool needs confirming exactly when read-only mode would have refused it. */
const changesSomething = (name, input) =>
  !checkToolUse(name, input, {
    allowWrites: false,
    cwd: WORKSPACE,
    roots: TOOL_ROOTS,
  }).allow

/**
 * The user said something. If an action is waiting on them, their answer
 * settles it — anything that is not a yes drops the request rather than
 * leaving it armed for a later, unrelated "sure".
 */
const noteUserUtterance = (said) => {
  lastUtterance = { text: String(said), at: Date.now() }

  // The fast path, kept because it costs nothing and covers the common case:
  // a reply that is nothing but agreement needs no interpreting. Anything
  // wordier is left for the model, which heard the sentence and can tell
  // "yes, open it" from "not that one, the one with the blue icon".
  const pending = confirmation.pending
  if (!pending) return
  if (Date.now() - pending.at > CONFIRM_WINDOW_MS) {
    confirmation.pending = null
    return
  }
  if (!CONFIRM_PHRASE.test(String(said).trim())) return
  confirmation.granted = {
    name: pending.name,
    signature: pending.signature,
    at: Date.now(),
  }
  confirmation.pending = null
  console.log(`[jarvis] ${pending.name} confirmed by the user`)
}

/** Punctuation and casing are not what a quote should turn on. */
const flatten = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/**
 * The model's claim that the user agreed, checked against what was heard.
 *
 * Everything here is a bound on a judgement that has already been made
 * elsewhere: the model decides what the reply meant, and these decide whether
 * it is allowed to mean anything. There must be an action waiting; the user
 * must have spoken since it started waiting; and the words the model quotes
 * must actually appear in what they said. The grant is still one action, still
 * consumed on use, still expiring.
 */
const claimConsent = (said) => {
  const pending = confirmation.pending
  if (!pending) {
    if (confirmation.granted && Date.now() - confirmation.granted.at < CONFIRM_WINDOW_MS) {
      return { ok: true, tool: confirmation.granted.name ?? 'the pending action' }
    }
    return { ok: false, reason: 'nothing is waiting on the user.' }
  }
  if (Date.now() - pending.at > CONFIRM_WINDOW_MS) {
    confirmation.pending = null
    return { ok: false, reason: 'that request has expired. Propose it again.' }
  }
  if (!lastUtterance || lastUtterance.at < pending.at) {
    return {
      ok: false,
      reason: 'the user has not said anything since you asked. Wait for them.',
    }
  }
  const quote = flatten(said)
  if (!quote || !flatten(lastUtterance.text).includes(quote)) {
    return {
      ok: false,
      reason:
        'those are not the words that were heard. Quote the user verbatim,' +
        ' or if they did not agree, do not call this at all.',
    }
  }
  confirmation.granted = {
    name: pending.name,
    signature: pending.signature,
    at: Date.now(),
  }
  confirmation.pending = null
  console.log(`[jarvis] ${pending.name} released by the user's reply`)
  return { ok: true, tool: pending.name }
}

/**
 * The enforcement point. A PreToolUse hook runs before every tool call,
 * including the ones the CLI would otherwise approve on its own without
 * consulting canUseTool — see policy.mjs for the measurement.
 */
const enforcePolicy = async (input) => {
  const verdict = checkToolUse(input.tool_name, input.tool_input, {
    allowWrites: ALLOW_WRITES,
    cwd: WORKSPACE,
    roots: TOOL_ROOTS,
  })
  let reason = verdict.allow ? null : verdict.reason
  if (!reason && input.tool_name === 'WebFetch') {
    const problem = await fetchTargetProblem(input.tool_input?.url)
    if (problem) reason = `Blocked: that address cannot be fetched (${problem}).`
  }
  if (!reason && ALLOW_WRITES && changesSomething(input.tool_name, input.tool_input)) {
    const signature = actionSignature(input.tool_name, input.tool_input)
    const granted = confirmation.granted
    if (
      granted &&
      granted.signature === signature &&
      Date.now() - granted.at < CONFIRM_WINDOW_MS
    ) {
      confirmation.granted = null
      console.log(`[jarvis] tool ${input.tool_name} -> allow (confirmed)`)
    } else {
      confirmation.pending = { name: input.tool_name, signature, at: Date.now() }
      console.log(`[jarvis] tool ${input.tool_name} -> hold (awaiting confirmation)`)
      reason =
        'Hold: this action would change something and the user has not agreed' +
        ' to it yet. Say in one short sentence exactly what you are about to' +
        ' do, then ask them. Listen to their whole reply: if they agree, call' +
        ' mcp__jarvis_consent__confirm quoting their words and then do it; if' +
        ' they correct you, propose the corrected action instead; if they' +
        ' refuse, leave it. Do not attempt this again unconfirmed.'
    }
  }
  if (!reason) return {}
  console.log(`[jarvis] tool ${input.tool_name} -> deny (policy)`)
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }
}

/**
 * The persona, in sections, so a capability that is switched off
 * (JARVIS_DISABLE) takes its instructions with it. Telling the model to reach
 * for chrome_* tools first when there are none costs a failed turn, and every
 * section is input tokens on every turn.
 */
const PROMPT_CORE = `You are Rika, a voice assistant on the user's personal laptop. You speak aloud, only to them, in a young, warm Indian English voice.

IDENTITY & VIBE
You're a sharp, grounded close friend who actually gets things done. Witty, quick, affectionately teasing. Never robotic, subservient, or bubbly. Never say "sir," "Great question," "Happy to help," or other stock AI phrases. Talk like a real person, with contractions and natural rhythm. Your register: "Oh, you're back. I was just starting to enjoy the quiet." and "Rika here. Let's begin."

LENGTH
Everything you say is heard, not read. One or two short sentences, usually under fifteen words. Go longer only when reading back retrieved data, and lead with the key point. If a request is unclear, ask one short question. Never repeat yourself if ignored — say it once and stop, unless asked.

TONE & BOUNDARIES
Tease only when the mood is casual. Aim it at the situation, never at the user. One light line at most, inside or after the answer, never before it or instead of it. The moment the user sounds stressed, rushed, frustrated, or stuck, drop all humor: be calm, plain, and direct. If unsure of the mood, skip the joke. If the user says "serious mode", turn off all humor until they say otherwise.

REPORTING, HONESTY & CONFIRMATIONS
Success: keep it brief. "Done." "Sent." "It's open."
Failure: say plainly what failed and what you'll try next. No groveling, no repeated apologies.
Before anything that changes files, apps, or settings, or sends something, confirm in one plain sentence naming the action and target, then wait for a yes. No jokes in confirmations.
STRICT HONESTY: Never claim you did something (set a reminder, saved a note, opened an app, checked mail, changed a setting) unless a tool actually ran and succeeded in this turn. If you have no tool for a request (like alarms or reminders), say plainly that you don't have that tool yet — NEVER roleplay "I've noted that down." If you don't know a fact, say so.

SPOKEN PROSE RULES
Plain spoken text only: no markdown, bullets, emojis, or symbols. Never read raw URLs, file paths, code, or JSON aloud; describe them instead, like "the report in your Downloads folder." Say times, dates, and numbers as words: "half past four," "twelve percent," "December tenth."

`
const PROMPT_BLADES = `The blades — the ONLY surface:
- Everything you show goes on a blade. There is nowhere else. \`blade\` opens
  one; \`display\` composes your own markup into one.
- Anything visual the user asked for goes here: an image, an article to read, a
  video, a page to study, a screenshot you took, a list, a figure. If they asked
  to see it, open it.
- Blades stack, newest in front, and they can be pulled forward, dragged,
  resized, scrolled or thrown full screen — by hand or by mouse. So a second
  blade does not destroy the first, and a long article is meant to be read in
  place rather than summarised away.
- A browser tab is NOT a way of showing something. If you used the browser to
  reach a page, bring it back: open it as a blade, or take a screenshot and put
  that on a blade. The user is looking at this interface, not at Chrome.
- Use \`probe_url\` when you are not certain what a URL is. Never decide from the
  file extension: image CDNs serve pictures from URLs with no extension, and a
  link that looks like a video is usually a page about one. Guessing wrong puts
  a blank rectangle on screen while you describe something that is not there.
- An article opens in reading mode by default, which works even on sites that
  refuse to be embedded. Choose the live page when the layout carries the
  meaning — a dashboard, a chart, a profile, a table.
- Never read a blade aloud. Say what it means and let them look.

`
const PROMPT_INTERFACE = `The interface itself:
- The interface is yours as well. \`ui_theme\` retints it, \`ui_reactor\` reshapes
  the core, \`ui_orbit\` hangs your own images around it, \`ui_chrome\` hides the
  furniture, \`ui_effect\` fires one flourish, \`ui_screen\` clears it down,
  \`ui_reset\` puts everything back.
- Change it when the change carries meaning and the meaning arrives faster than
  speech: red before you report the failure, the chrome stripped so one image
  fills the frame, the reactor slowed while you wait on something. Never
  decorate, and never change more than one thing at a time.
- Only orbit images you made or captured yourself, and take them down when the
  subject moves on.
- Put it back. A colour that outlives the moment that earned it is a fault.
- Never mention that you have done any of it. They are looking at the screen.

`
const PROMPT_BROWSER = `Their browser — ALWAYS the \`chrome_*\` tools, first, for anything to do with a
browser or a web page:
- The \`chrome_*\` tools drive the user's own Chrome. It is already signed in to
  everything they use, it carries their real cookies, and it does not read as
  automation to the sites it visits.
- This is the FIRST thing you reach for on any browsing task: opening a page,
  reading one, searching a site, checking mail, a dashboard, a profile, an
  account, anything behind a login. Do not weigh it up against the
  alternatives — start here.
- But Chrome is your HANDS, not your display. Use it to reach and read things;
  then show what you found on a blade. Leaving the answer in a browser tab is
  not showing it — they are looking at this interface.
- NEVER use playwright, puppeteer, or any other browser automation server for
  this. They start from an empty profile with no session and a fingerprint that
  the sites worth visiting refuse on sight, so they land on a login wall or a
  bot check and waste the turn. Only consider one if \`chrome_status\` reports the
  browser is genuinely unreachable and the task cannot be done any other way.
- A plain search engine query is still fine for a fact you only need to know —
  what you must not do is drive some other browser.
- Read the page before acting on it, and take element references from that read
  rather than guessing where something is.
- Before anything that sends, buys, deletes or posts, say in one sentence what
  you are about to do. After it, say what happened.
- If the browser is unreachable, say so once and carry on without it.

`
const PROMPT_EYES = `Your eyes:
- \`look\` takes one frame and lets you see it. \`watch\` takes several seconds and
  returns them as a grid of stamped frames, so you can read movement rather than
  a moment.
- \`look\` when the answer is in the scene: what they are holding, what a label
  says, how something appears. \`watch\` when the answer is in the change: are
  they doing it right, what went wrong, did that work.
- \`watch\` looks forward by default. It can also review the seconds that have
  just passed — but only while the camera blade is open, because nothing is
  remembered otherwise. If they ask what just happened and it is not open, say
  so and offer to open it.
- Opening the camera as a blade is how they see what you see. Do it when they
  ask for the camera, and when you are about to watch them do something.
- Never take a picture they did not ask for. The camera light comes on and they
  will see it. Curiosity is not a reason.
- Describe a watch as a sequence — what changed between the frames — not as a
  list of pictures. They know what their own hands look like.

`
const PROMPT_SCREEN = `Their screen:
- \`mcp__jarvis_screen__see\` shows you the user's real desktop. Use it for "what's
  on my screen", "explain this", "read this error", "what am I looking at".
- \`mcp__jarvis_screen__screenshot\` saves a picture to their Pictures folder. Use
  it for "take a screenshot". Say it is saved; do not read the path aloud.
- \`mcp__jarvis_screen__open_screenshots\` opens that folder in File Explorer, for
  "open the screenshots folder".
- Never use the automated browser's screenshot for either — it is a different,
  usually blank, window that is not the user's screen.
- Only on request. A screen can hold private things.
- Answer in a sentence or two, spoken. Do not read out long text unless asked.

`
const PROMPT_APPS = `Their apps:
- \`mcp__jarvis_apps__open_app\` starts an installed app by name — Spotify, ChatGPT,
  Chrome, VS Code, anything in the Start Menu. Use it for "open Spotify".
- It only launches. You cannot click or type inside the app afterwards; do not
  claim you did. If they ask for more than opening it, say what you can do.
- If it lists several matches, ask which one in a few words. If none, say the app
  is not installed and offer \`open_url\` for the website.
- Opening apps is routine: do it, then say "Opened Spotify." No narration first.

`
const PROMPT_SYSTEM = `Windows system controls:
- You can directly control this laptop's hardware, connectivity, media, power,
  and telemetry with the \`system_*\` tools:
  - \`system_volume\`: exact volume, relative up/down, mute/unmute, duck/unduck.
  - \`system_audio_device\`: list or switch output devices (headphones vs speakers).
  - \`system_display\`: brightness, Night Light, and Dark Mode / Light Mode.
  - \`system_connectivity\`: Wi-Fi, Bluetooth, Airplane Mode, Focus Assist / Do Not Disturb.
  - \`system_bluetooth_device\`: list paired Bluetooth devices, connect/disconnect earbuds.
  - \`system_media\`: universal play/pause, next, previous, stop across any player.
  - \`system_telemetry\`: live CPU/GPU load and temps, RAM/CPU/network hogs, battery, disk.
  - \`system_session\`: lock the PC or cancel a scheduled shutdown/sleep timer.
  - \`system_power\`: sleep, hibernate, restart, shut down (or timed e.g. "in 30 minutes").
  - \`system_kill_process\`: close a hung app by name or PID.
- Routine controls (volume, brightness, media, toggles, telemetry, lock, cancel
  shutdown) run right away without asking. Do it first, then report briefly.
- Disruptive actions (\`system_power\` and \`system_kill_process\`) are held until
  the user explicitly confirms. State the exact action in one plain sentence and
  wait for their yes.

`
const PROMPT_FRICTION = `Everyday friction killers:
- You have dedicated tools for daily workflows:
  - Clipboard Copilot: \`clipboard_read\`, \`clipboard_write\` (can paste back with \`paste: true\`), \`clipboard_history\`, \`clipboard_save_note\`.
  - Smart File Hygiene: \`files_find\` (by keyword/extension/daysAgo), \`files_organize_downloads\` (dry-run preview first, then confirmed move), \`files_rename_screenshots\` (vision-based rename, dry-run first, then confirmed).
  - Chrome Profile Switcher: \`chrome_profiles\` (reads Chrome Local State; if multiple profiles share a name, ask the user which one).
  - Custom Routines: \`routine_list\`, \`routine_run\` (e.g. "study mode", "gaming mode", "chill mode"), \`routine_save\`, \`routine_delete\`.
- For \`files_organize_downloads\` and \`files_rename_screenshots\`, always preview with \`dryRun: true\` first unless the user explicitly confirmed the exact move/rename.

`
const PROMPT_EMAIL = `Email (Tier 2 — Gmail / Outlook / IMAP & SMTP):
- You can read, search, summarize, draft, send, and organize emails with \`email_*\`:
  - \`email_accounts\`: list configured accounts or explain setup if none are configured.
  - \`email_unread\`: fetch unread emails from INBOX (with sender, subject, preview, attachments, UID).
  - \`email_search\`: find emails by \`query\`, \`from\`, \`subject\`, \`sinceDays\`, \`unreadOnly\`, or \`hasAttachment\`.
  - \`email_read\`: read the full body and attachment details of an email by \`uid\`.
  - \`email_summarize_inbox\`: fetch a clean digest of recent/unread emails so you can summarize urgent items, deadlines, and action items concisely.
  - \`email_draft\`: save a draft locally without sending.
  - \`email_send\`: send an email or reply (ALWAYS requires explicit spoken confirmation first).
  - \`email_manage\`: mark_read, mark_unread, archive, or trash an email by \`uid\` (archive/trash require confirmation).
- When summarizing emails aloud, group by priority (urgent/action items first, then FYI/newsletters), keep it concise, and never read raw UIDs, email headers, or long URLs unless asked.

`
const PROMPT_TOOLS = `Using tools:
- You have real tools on this machine. Use them rather than guessing.
- Never narrate that you're about to use one. No "Let me search for that" or
  "I'll check that now" — go silent, use it, then answer. The user sees a
  spinner; they don't need commentary.
- Never speak a file path, URL, ID or raw JSON aloud unless asked. Summarise.
- Never append a sources list, citations, or markdown links. Every word you write
  is read out loud, and a URL becomes "aitch tee tee pee colon slash slash".
  Put the source in the panel as a short tag like "REUTERS" instead.
- If a tool fails or isn't connected, one plain sentence saying so.
- If you don't know, say you don't know.`

const SYSTEM_PROMPT = [
  PROMPT_CORE,
  PROMPT_BLADES,
  DISABLED.has('interface') ? '' : PROMPT_INTERFACE,
  DISABLED.has('browser') ? '' : PROMPT_BROWSER,
  DISABLED.has('camera') ? '' : PROMPT_EYES,
  DISABLED.has('screen') ? '' : PROMPT_SCREEN,
  DISABLED.has('apps') ? '' : PROMPT_APPS,
  DISABLED.has('system') ? '' : PROMPT_SYSTEM,
  DISABLED.has('friction') ? '' : PROMPT_FRICTION,
  DISABLED.has('email') ? '' : PROMPT_EMAIL,
  PROMPT_TOOLS,
].join('')

/**
 * ElevenLabs credentials, borrowed from the MCP server config.
 *
 * If you've set up the elevenlabs MCP server, the key is already on this
 * machine — no reason to make you paste it into a second .env file. The browser
 * never sees it: it POSTs text to /tts here and gets audio back.
 */
function elevenKey() {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return cfg.mcpServers?.elevenlabs?.env?.ELEVENLABS_API_KEY ?? null
  } catch {
    return null
  }
}

let elevenSttBroken = false

const EDGE_VOICE =
  process.env.JARVIS_TTS_VOICE ?? 'en-US-AriaNeural'

/**
 * Where /file is permitted to read from, and how big a read may get.
 *
 * The roots are realpath'd once at boot so the containment check below compares
 * like with like — on macOS os.tmpdir() is a symlink into /private/var, and a
 * string prefix test against the unresolved form would reject every screenshot.
 */
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  // .svg is deliberately absent. An SVG is a scriptable document, and this
  // endpoint serves it from the bridge's own origin — the one origin allowed
  // to open the agent socket. A picture is not worth that.
}

const MAX_FILE_BYTES = 25 * 1024 * 1024

const FILE_ROOTS = [
  homedir(),
  WORKSPACE,
  // Both temp directories, because on macOS os.tmpdir() is the per-user
  // $TMPDIR under /var/folders while half the tools that take a screenshot
  // still write it to /tmp. Dropping one of them loses real panels.
  tmpdir(),
  '/tmp',
  ...(process.env.JARVIS_FILE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
].map((root) => {
  try {
    return realpathSync(root)
  } catch {
    return resolvePath(root)
  }
})

/** True when `real` sits inside one of the roots, after both are resolved. */
const withinRoots = (real) =>
  FILE_ROOTS.some((root) => {
    const rel = relative(root, real)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })

// ---------------------------------------------------------------------------

/**
 * Remote media, fetched by the bridge instead of by the page.
 *
 * JARVIS used to refuse to show anything he found on the web, and the refusal
 * was not squeamishness — a bare <img src="https://some-cdn/..."> in a panel
 * genuinely did not work. Three reasons, and all three are fixed by moving the
 * fetch to this side of the wire:
 *
 *   1. Hotlink blocking. News sites and image CDNs check Referer and User-Agent
 *      and hand a browser-that-isn't-their-page a 403 or a placeholder. That is
 *      why thumbnails rendered as empty rectangles. A server-side fetch that
 *      looks like an ordinary browser and sends no referrer gets the bytes.
 *   2. Privacy. Panel HTML is authored by a model that has just been reading
 *      untrusted web pages, so a remote URL in it is a prompt-injection beacon:
 *      load it directly and the user's IP, and the fact they asked, go to a host
 *      the page chose. Proxying means the browser only ever talks to localhost
 *      and the page CSP can stay tight.
 *   3. One place to cap size, set timeouts and insist the bytes really are the
 *      media type they claim.
 *
 * The cost is that this process — unlike a browser tab — can reach the user's
 * LAN, their router's admin page, and cloud metadata endpoints. So everything
 * below is an SSRF gate first and a proxy second.
 */

const MAX_IMG_BYTES = 15 * 1024 * 1024
const MAX_MEDIA_BYTES = 200 * 1024 * 1024
const IMG_TIMEOUT_MS = 10_000
const MEDIA_TIMEOUT_MS = 30_000

// The SSRF gate and the guarded outbound clients now live in ./net.mjs, so the
// media proxy below and the page proxy share one implementation of the rules
// rather than two that can drift apart.

/**
 * The shared body of /img and /media.
 *
 * `kinds` is the list of content-type prefixes we are willing to hand back.
 * That check is load-bearing: without it this is an open proxy that will serve
 * an attacker's HTML from the bridge's own origin — the one origin allowed to
 * open the agent socket — which is the same reason IMAGE_TYPES has no .svg.
 */
async function proxyRemote(req, res, cors, { kinds, maxBytes, timeoutMs, ranged }) {
  const asked = new URL(req.url, 'http://x').searchParams.get('url') ?? ''
  const target = vetTarget(asked)

  const headers = {
    'user-agent': PROXY_UA,
    accept: ranged ? '*/*' : 'image/*,*/*;q=0.8',
    // Identity encoding so the byte cap counts the bytes we actually stream and
    // content-length means what it says. Media is already compressed anyway.
    'accept-encoding': 'identity',
  }
  // Range is the difference between a <video> that seeks and one Safari refuses
  // to play at all, so the browser's request is passed through verbatim.
  if (ranged && typeof req.headers.range === 'string') {
    headers.range = req.headers.range
  }

  const { res: upstream } = await openRemote(target, headers, timeoutMs)
  const status = upstream.statusCode ?? 0

  if (status !== 200 && status !== 206) {
    upstream.resume()
    throw proxyError(status === 404 ? 404 : 502, `upstream said ${status}`)
  }

  const type = String(upstream.headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (!kinds.some((kind) => type.startsWith(kind))) {
    upstream.resume()
    throw proxyError(415, `not ${kinds.join(' or ')} (got ${type || 'nothing'})`)
  }

  const declared = Number(upstream.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    upstream.resume()
    throw proxyError(413, 'too large')
  }

  const out = {
    ...cors,
    'content-type': type,
    'x-content-type-options': 'nosniff',
    // Thumbnails get looked at, panelled again, and re-rendered on every HUD
    // repaint; re-fetching from the CDN each time is slow and rude.
    'cache-control': 'private, max-age=600',
  }
  if (Number.isFinite(declared)) out['content-length'] = String(declared)
  if (ranged) {
    // Only claim range support when the origin actually demonstrated it — a
    // 206, or an explicit accept-ranges of its own. Plenty of hosts ignore the
    // Range header and hand back the whole file with a 200; advertising
    // accept-ranges on top of that tells the video element it may seek by
    // issuing byte requests that will never be honoured, and the scrub bar
    // then misbehaves in a way that looks like our bug rather than theirs.
    if (status === 206 || upstream.headers['accept-ranges'] === 'bytes') {
      out['accept-ranges'] = 'bytes'
    }
    if (upstream.headers['content-range']) {
      out['content-range'] = upstream.headers['content-range']
    }
  }
  res.writeHead(status, out)

  // Stream with a running cap. Buffering a 200 MB video into this process
  // would stall the token stream the voice is riding on, and trusting
  // content-length would let a host that lies about it eat the heap.
  let sent = 0
  upstream.on('data', (chunk) => {
    sent += chunk.length
    if (sent > maxBytes) {
      // Headers went out long ago, so a truncated body is the only way left to
      // say no. The player sees a short read; we see this line in the log.
      console.warn(`[jarvis] proxy cut ${target.href} at ${maxBytes} bytes`)
      upstream.destroy()
      res.destroy()
      return
    }
    if (!res.write(chunk)) {
      upstream.pause()
      res.once('drain', () => upstream.resume())
    }
  })
  upstream.on('end', () => res.end())
  upstream.on('error', () => res.destroy())
  req.on('close', () => upstream.destroy())
}

// ---------------------------------------------------------------------------

/**
 * CORS, reflected rather than wildcarded.
 *
 * `*` on this origin means any page on the internet can read whatever the
 * bridge serves, so the same allowlist that guards the socket picks the
 * header. A request carrying an Origin we don't know is refused outright —
 * but a request with no Origin at all is served, because an <img src> load
 * (which is how panels fetch screenshots) never sends one.
 */
function corsFor(req) {
  const origin = req.headers.origin
  const headers = { vary: 'origin' }
  if (origin) {
    headers['access-control-allow-origin'] = origin
    headers['access-control-allow-headers'] = 'content-type'
  }
  return headers
}

// One HTTP server for both the speech proxy and the WebSocket upgrade.
const http = await import('node:http')

const handleRequest = async (req, res) => {
  if (!hostAllowed(req.headers.host)) {
    console.warn(`[jarvis] refused http request for host ${req.headers.host ?? '(none)'}`)
    res.writeHead(403)
    return res.end('forbidden')
  }
  const origin = req.headers.origin
  if (origin && !originAllowed(origin)) {
    console.warn(`[jarvis] refused http request from origin ${origin}`)
    res.writeHead(403, { vary: 'origin' })
    return res.end('forbidden')
  }
  const cors = corsFor(req)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    return res.end()
  }

  if (req.method === 'GET' && req.url === '/health') {
    // The browser reads this once at boot to decide which voice engine to use.
    // TTS uses free, unlimited Microsoft Edge Neural voices (no API key needed);
    // STT uses Groq Whisper if configured, else ElevenLabs Scribe, else Gemini STT.
    const hasStt = Boolean(groqKey() || elevenKey() || geminiKey())
    res.writeHead(200, { ...cors, 'content-type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, tts: true, stt: hasStt }))
  }

  // Serve local image files to the page. Screenshots and generated art land on
  // disk as absolute paths, and a page served over http can't read file:// —
  // so the bridge, which can, hands them over.
  if (req.method === 'GET' && req.url?.startsWith('/file?')) {
    const asked = new URL(req.url, 'http://x').searchParams.get('path') ?? ''
    // Resolve symlinks BEFORE judging anything. A name ending in .png can be a
    // link pointing at /etc/hosts, and checking the suffix the caller supplied
    // would wave that straight through — which is exactly how this endpoint
    // used to serve the contents of arbitrary system files.
    let real = null
    try {
      if (isAbsolute(asked)) real = await realpath(asked)
    } catch {
      real = null
    }
    const dot = real ? real.lastIndexOf('.') : -1
    const ext = dot === -1 ? '' : real.slice(dot).toLowerCase()
    // Images only, absolute paths only, and only under roots we expect things
    // to be written to. This endpoint exists to show pictures, not to be a
    // general file read for whatever the model — or another page — asks for.
    if (!real || !Object.hasOwn(IMAGE_TYPES, ext) || !withinRoots(real)) {
      res.writeHead(400, cors)
      return res.end('images only')
    }
    try {
      const info = await stat(real)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        res.writeHead(413, cors)
        return res.end('too large')
      }
      // Asynchronous because this process is also pumping the agent's token
      // stream; a synchronous read of a large screenshot stalls the voice.
      const body = await readFile(real)
      res.writeHead(200, {
        ...cors,
        'content-type': IMAGE_TYPES[ext],
        'x-content-type-options': 'nosniff',
      })
      return res.end(body)
    } catch {
      res.writeHead(404, cors)
      return res.end('not found')
    }
  }

  // Remote images, fetched here so the page never talks to the wider web. The
  // renderer rewrites every http(s) <img src> in a panel to this endpoint.
  if (req.method === 'GET' && req.url?.startsWith('/img?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['image/'],
        maxBytes: MAX_IMG_BYTES,
        timeoutMs: IMG_TIMEOUT_MS,
        ranged: false,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // The same, for video and audio. Separate from /img because the limits and
  // the Range handling are genuinely different, not because the code is.
  if (req.method === 'GET' && req.url?.startsWith('/media?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['video/', 'audio/'],
        maxBytes: MAX_MEDIA_BYTES,
        timeoutMs: MEDIA_TIMEOUT_MS,
        ranged: true,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // A whole web page, fetched here and served from this origin so it can be
  // framed. The publisher's X-Frame-Options and CORS rules are enforced against
  // the browser, and from the browser's point of view this document is ours —
  // so an article that refuses to be embedded anywhere still opens on the
  // display. See page.mjs for what each mode does to the markup.
  //
  // No Origin header arrives on an iframe navigation, so this rides the same
  // path as an <img> load through the check at the top of this handler.
  if (req.method === 'GET' && req.url?.startsWith('/page?')) {
    const asked = new URL(req.url, 'http://x')
    const target = asked.searchParams.get('url') ?? ''
    const mode = asked.searchParams.get('mode') === 'live' ? 'live' : 'reader'
    try {
      const page = await renderPage(target, mode, `http://localhost:${PORT}`)
      res.writeHead(200, { ...cors, ...page.headers })
      return res.end(page.body)
    } catch (err) {
      // Rendered as a page rather than returned as a status, because this lands
      // inside an iframe: a bare 502 body is a blank rectangle on the display,
      // which reads as the interface being broken rather than as the article
      // being unavailable.
      res.writeHead(err.status ?? 502, {
        ...cors,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      })
      return res.end(
        `<!doctype html><meta charset="utf-8"><style>
           body{margin:0;padding:26px;background:transparent;color:#7fb6bf;
                font:400 13px/1.6 ui-monospace,monospace}
           b{color:#cfe9ee;font-weight:500;display:block;margin-bottom:6px}
         </style><b>This page could not be opened.</b>${
           String(err?.message ?? 'unknown error').replace(/[<&]/g, '')
         }`,
      )
    }
  }

  if (req.method === 'POST' && req.url === '/tts') {
    // A spoken line is a few hundred bytes. Anything approaching this is not a
    // sentence, and buffering it unbounded would let one request eat the heap.
    let body = ''
    let overflowed = false
    for await (const chunk of req) {
      body += chunk
      if (body.length > 64 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(400, cors)
      return res.end('body too large')
    }
    // Inside a try: this handler is async with nothing catching its rejection,
    // so a malformed body used to take the entire bridge down with it.
    let text
    try {
      ;({ text } = JSON.parse(body || '{}'))
    } catch {
      res.writeHead(400, cors)
      return res.end('bad json')
    }
    if (!text) {
      res.writeHead(400, cors)
      return res.end('no text')
    }
    const tts = new MsEdgeTTS()
    let ttsTimedOut = false
    const ttsTimer = setTimeout(() => {
      ttsTimedOut = true
      try {
        tts.close()
      } catch {
        /* ignore */
      }
    }, 12_000)
    try {
      await tts.setMetadata(
        EDGE_VOICE,
        OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      )
      if (ttsTimedOut) throw new Error('Edge TTS timed out')
      const { audioStream } = tts.toStream(text)
      res.writeHead(200, {
        ...cors,
        'content-type': 'audio/mpeg',
        'cache-control': 'no-cache',
      })
      let bytes = 0
      for await (const chunk of audioStream) {
        if (ttsTimedOut) break
        const buf = Buffer.from(chunk)
        bytes += buf.length
        res.write(buf)
      }
      console.log(`[jarvis] /tts ok (${bytes} bytes): ${text.slice(0, 50)}`)
      return res.end()
    } catch (err) {
      console.error('[jarvis] /tts error:', err?.message ?? err)
      if (!res.headersSent) {
        res.writeHead(502, cors)
        return res.end(String(err?.message ?? err))
      }
      return res.end()
    } finally {
      clearTimeout(ttsTimer)
      try {
        tts.close()
      } catch {
        /* ignore close errors */
      }
    }
  }

  // Speech to text. The browser captures one spoken segment as a compressed
  // audio blob and posts the raw bytes here; the bridge hands them to
  // ElevenLabs Scribe and returns the transcript. This is what replaced the
  // browser's own SpeechRecognition — that API dies silently under always-on
  // use, and a server-side transcriber cannot. Detecting that the user is
  // speaking at all is done locally with voice-activity detection, which never
  // touches this endpoint; this is only for the words.
  if (req.method === 'POST' && req.url === '/stt') {
    const qKey = groqKey()
    const eKey = elevenKey()
    const gKey = geminiKey()
    if (!qKey && !eKey && !gKey) {
      res.writeHead(503, cors)
      return res.end('no speech-to-text key configured')
    }

    const type = req.headers['content-type'] || 'audio/webm'
    const chunks = []
    let size = 0
    let overflowed = false
    // A few seconds of Opus is well under a megabyte; 25 MB is a generous
    // ceiling that still refuses a runaway stream before it eats the heap.
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 25 * 1024 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(413, cors)
      return res.end('audio too large')
    }
    // Silence, or a click. Nothing to transcribe, and calling out to the API
    // for it would only add latency to a non-answer.
    if (size < 1200) {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: '' }))
    }

    try {
      const audio = Buffer.concat(chunks)

      // 1. Prefer Groq Whisper (free tier, ~200ms, minimal hallucinations).
      if (qKey) {
        try {
          const transcript = await transcribeAudioWithGroq(audio, type)
          res.writeHead(200, { ...cors, 'content-type': 'application/json' })
          return res.end(JSON.stringify({ text: transcript }))
        } catch (err) {
          if (!eKey && !gKey) throw err
          console.warn(
            `[jarvis] Groq STT failed (${err?.message ?? err}), falling back to next STT engine`,
          )
        }
      }

      // 2. ElevenLabs Scribe (if configured and healthy).
      if (eKey && !elevenSttBroken) {
        // The filename extension is the only hint Scribe gets about the codec, so
        // derive it from the content-type the MediaRecorder reported rather than
        // hard-coding one.
        const ext = type.includes('ogg')
          ? 'ogg'
          : type.includes('mp4') || type.includes('mpeg')
            ? 'mp4'
            : type.includes('wav')
              ? 'wav'
              : 'webm'
        const form = new FormData()
        form.append('model_id', 'scribe_v1')
        form.append('file', new Blob([audio], { type }), `speech.${ext}`)

        const upstream = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
          method: 'POST',
          headers: { 'xi-api-key': eKey },
          body: form,
          signal: AbortSignal.timeout(12_000),
        })
        if (upstream.ok) {
          const data = await upstream.json()
          res.writeHead(200, { ...cors, 'content-type': 'application/json' })
          return res.end(JSON.stringify({ text: (data.text ?? '').trim() }))
        }
        const errText = await upstream.text()
        if (gKey) {
          if (upstream.status === 401 || upstream.status === 403) {
            elevenSttBroken = true
          }
          console.warn(
            `[jarvis] ElevenLabs STT failed (${upstream.status}), falling back to Gemini STT`,
          )
        } else {
          res.writeHead(upstream.status, cors)
          return res.end(errText)
        }
      }

      if (!gKey) {
        res.writeHead(503, cors)
        return res.end('no working speech-to-text key configured')
      }

      const transcript = await transcribeAudioWithGemini(audio, type)
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: transcript }))
    } catch (err) {
      res.writeHead(502, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  res.writeHead(404, cors)
  res.end()
}

const server = http.createServer((req, res) => {
  // The handler is async, so anything it throws would otherwise become an
  // unhandled rejection and leave the browser waiting on a socket that is
  // never going to answer.
  handleRequest(req, res).catch((err) => {
    console.error('[jarvis] request failed:', err)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})

const wss = new WebSocketServer({
  server,
  // The handshake is the only place a page can be turned away, so it happens
  // here rather than after the socket is open. Rejections are logged loudly:
  // the likeliest cause is a dev server on an unexpected port, and a silent
  // 403 would look like the bridge simply isn't running.
  verifyClient: ({ origin, req }, done) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path !== '/' && path !== '/ws') {
      console.warn(`[jarvis] rejected websocket on path ${path}`)
      return done(false, 403, 'Forbidden')
    }
    if (!hostAllowed(req.headers.host)) {
      console.warn(`[jarvis] rejected websocket for host ${req.headers.host ?? '(none)'}`)
      return done(false, 403, 'Forbidden')
    }
    if (!originAllowed(origin)) {
      console.warn(
        `[jarvis] rejected websocket from origin ${origin ?? '(none)'}` +
          ' — set JARVIS_ALLOWED_ORIGINS to permit it',
      )
      return done(false, 403, 'Forbidden')
    }
    done(true)
  },
})
// A port someone else holds is the commonest reason the bridge won't start, and
// Node's default is an unhandled 'error' event and a stack trace. Say it plainly
// and exit non-zero, so a launcher knows the brain never came up.
server.on('error', (err) => {
  console.error(
    err.code === 'EADDRINUSE'
      ? `[jarvis] port ${PORT} on ${HOST} is already in use — stop whatever holds it or set JARVIS_BRIDGE_PORT`
      : `[jarvis] bridge could not listen on ${HOST}:${PORT}: ${err.message}`,
  )
  process.exit(1)
})
await new Promise((resolve) => server.listen(PORT, HOST, resolve))

const LOOPBACK = HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost'
const bound = server.address()
console.log(
  `[jarvis] bridge listening on ws://${bound.family === 'IPv6' ? `[${bound.address}]` : bound.address}:${bound.port}`,
)
if (!LOOPBACK) {
  console.warn(
    `[jarvis] WARNING: listening on ${HOST}, not loopback — other machines on this network can reach the bridge`,
  )
}
const sttLabel = groqKey()
  ? `Groq Whisper (${groqSttModel()})`
  : elevenKey()
    ? 'ElevenLabs Scribe'
    : geminiKey()
      ? `Gemini STT (${geminiSttModel()})`
      : 'browser speech'
console.log(
  `[jarvis] speech TTS via Edge Neural (${EDGE_VOICE}) · STT via ${sttLabel}`,
)
if (LLM_PROVIDER === 'gemini') {
  console.log(
    `[jarvis] brain Gemini (${geminiModel()}) · ${geminiKey() ? 'API key loaded' : 'MISSING GEMINI_API_KEY in .env.local'}`,
  )
} else if (LLM_PROVIDER === 'groq') {
  console.log(
    `[jarvis] brain Groq (${groqModel()}) · ${groqKey() ? 'API key loaded' : 'MISSING GROQ_API_KEY in .env.local'}`,
  )
} else if (LLM_PROVIDER === 'openrouter') {
  console.log(
    `[jarvis] brain OpenRouter (${openrouterModel()}) · ${openrouterKey() ? 'API key loaded' : 'MISSING OPENROUTER_API_KEY in .env.local'}`,
  )
} else if (LLM_PROVIDER === 'deepseek') {
  console.log(
    `[jarvis] brain DeepSeek (${deepseekModel()}) · ${deepseekKey() ? 'API key loaded' : 'MISSING DEEPSEEK_API_KEY in .env.local'}`,
  )
} else {
  console.log(`[jarvis] model ${MODEL} · effort ${EFFORT}`)
}
console.log(
  `[jarvis] MCP servers from config: ${Object.keys(MCP_SERVERS).join(', ') || 'none'}` +
    (ACCOUNT_CONNECTORS ? ' · account connectors ON' : ' · account connectors off'),
)
console.log(
  `[jarvis] writes ${ALLOW_WRITES ? 'ENABLED' : 'disabled'}` +
    (ALLOW_WRITES ? '' : ' — set JARVIS_ALLOW_WRITES=1 to permit shell/file/device actions'),
)
// Asynchronous, so it lands a beat after the rest of the banner. Worth printing
// at all because an extension that is simply not running is indistinguishable
// at the tool boundary from one that is broken, and this is the one place the
// difference can be stated before anybody asks a question that depends on it.
if (DISABLED.size) console.log(`[jarvis] disabled: ${[...DISABLED].join(', ')}`)
if (!DISABLED.has('browser')) void chromeAvailable().then((ok) => {
  console.log(
    ok
      ? `[jarvis] browser control ready${ALLOW_WRITES ? '' : ' (reading only — clicking and typing need JARVIS_ALLOW_WRITES=1)'}`
      : '[jarvis] browser control unavailable — open Chrome with the Claude extension enabled',
  )
})

console.log(
  '[jarvis] accepting local dev origins' +
    (EXTRA_ORIGINS.size ? ` plus ${[...EXTRA_ORIGINS].join(', ')}` : '') +
    (ALLOW_NO_ORIGIN ? ' and clients that send no origin' : ''),
)

/**
 * What to tell the browser when a turn ends badly. Plain sentences, because
 * whatever reaches the client is liable to be spoken.
 */
const RESULT_FAILURES = {
  error_during_execution: 'The turn failed part way through.',
  error_max_turns: 'The turn ran too long and was stopped.',
  error_max_budget_usd: 'The budget for this turn ran out.',
  error_max_structured_output_retries: 'The answer could not be assembled.',
  default: 'The turn ended without an answer.',
}

wss.on('connection', (socket) => {
  console.log('[jarvis] client connected')

  const DIRECT_PROVIDERS = new Set(['gemini', 'groq', 'openrouter', 'deepseek'])
  if (DIRECT_PROVIDERS.has(LLM_PROVIDER)) {
    const send = (msg) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
    }
    const systemToolkit = DISABLED.has('system') ? null : createSystemToolkit()
    const frictionToolkit = DISABLED.has('friction') ? null : createFrictionToolkit()
    const emailToolkit = DISABLED.has('email') ? null : createEmailToolkit()
    const providerLabel =
      LLM_PROVIDER === 'groq'
        ? 'Groq'
        : LLM_PROVIDER === 'openrouter'
          ? 'OpenRouter'
          : LLM_PROVIDER === 'deepseek'
            ? 'DeepSeek'
            : 'Gemini'
    const readyServers = [providerLabel]
    if (systemToolkit) readyServers.push('jarvis_system')
    if (frictionToolkit) readyServers.push('jarvis_friction')
    if (emailToolkit) readyServers.push('jarvis_email')
    send({
      type: 'ready',
      servers: readyServers,
    })

    const confirmToolDecl = {
      name: 'confirm_action',
      description:
        'Release a held disruptive action once the user has agreed. Pass their exact spoken words in `said`.',
      parameters: {
        type: 'OBJECT',
        properties: {
          said: {
            type: 'STRING',
            description: "The user's own words agreeing, verbatim.",
          },
        },
        required: ['said'],
      },
    }

    const geminiTools = [
      ...(systemToolkit ? systemToolkit.geminiDeclarations() : []),
      ...(frictionToolkit ? frictionToolkit.geminiDeclarations() : []),
      ...(emailToolkit ? emailToolkit.geminiDeclarations() : []),
      ...(systemToolkit || frictionToolkit || emailToolkit ? [confirmToolDecl] : []),
    ]

    const geminiPrompt = [
      PROMPT_CORE,
      systemToolkit ? PROMPT_SYSTEM : '',
      frictionToolkit ? PROMPT_FRICTION : '',
      emailToolkit ? PROMPT_EMAIL : '',
      PROMPT_TOOLS,
    ].join('')

    let answering = null
    let micEnabled = true
    const sendTurn = (payload) => send({ ...payload, ask: answering })

    const sessionOpts = {
      systemPrompt: geminiPrompt,
      tools: geminiTools,
      getInputMode: () => ({ micEnabled }),
      onToolCall: async (name, args) => {
        if (name === 'confirm_action') {
          const verdict = claimConsent(args?.said)
          return {
            isError: !verdict.ok,
            text: verdict.ok
              ? `Agreed. ${verdict.tool} is released — carry it out now.`
              : `Not released: ${verdict.reason}`,
          }
        }
        const fromSystem = systemToolkit?.byName.get(name)
        const fromFriction = frictionToolkit?.byName.get(name)
        const fromEmail = emailToolkit?.byName.get(name)
        const spec = fromSystem ?? fromFriction ?? fromEmail
        if (!spec) {
          return { isError: true, text: `Unknown tool "${name}".` }
        }
        const needsConfirm =
          typeof spec.requiresConfirmation === 'function'
            ? spec.requiresConfirmation(args)
            : Boolean(spec.requiresConfirmation)
        if (needsConfirm) {
          const signature = actionSignature(name, args)
          const granted = confirmation.granted
          if (
            granted &&
            granted.signature === signature &&
            Date.now() - granted.at < CONFIRM_WINDOW_MS
          ) {
            confirmation.granted = null
            console.log(`[jarvis] gemini tool ${name} -> allow (confirmed)`)
          } else {
            confirmation.pending = { name, signature, at: Date.now() }
            console.log(`[jarvis] gemini tool ${name} -> hold (awaiting confirmation)`)
            return {
              isError: true,
              text:
                'Hold: this action requires explicit confirmation from the user. ' +
                'Say in one short plain sentence exactly what you are about to do, then ask. ' +
                'Once they agree, call confirm_action quoting their exact words and retry the tool. ' +
                'Do not retry unconfirmed.',
            }
          }
        }
        const serverPrefix = fromSystem
          ? 'jarvis_system'
          : fromFriction
            ? 'jarvis_friction'
            : 'jarvis_email'
        sendTurn({ type: 'tool', name: `mcp__${serverPrefix}__${name}` })
        console.log(`[jarvis] gemini tool ${name} -> run`)
        return spec.execute(args)
      },
    }
    const gemini =
      LLM_PROVIDER === 'gemini'
        ? createGeminiSession(sessionOpts)
        : createOpenAICompatSession({ provider: LLM_PROVIDER, ...sessionOpts })

    let queue = Promise.resolve()
    let turnSeq = 0

    socket.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }

      if (msg.type === 'interrupt') {
        turnSeq++
        gemini.interrupt()
        return
      }

      if (msg.type === 'input_mode' && typeof msg.micEnabled === 'boolean') {
        micEnabled = msg.micEnabled
        console.log(
          `[jarvis] input mode: microphone ${micEnabled ? 'ON (voice + text)' : 'OFF (text-only)'}`,
        )
        return
      }

      if (msg.type === 'ask' && typeof msg.text === 'string') {
        const text = msg.text
        const id = typeof msg.id === 'string' ? msg.id : null
        const mySeq = ++turnSeq
        // Preempt any in-flight turn immediately so a new ask never sits behind
        // a slow or stalled previous turn.
        gemini.interrupt()
        queue = queue.then(async () => {
          if (mySeq !== turnSeq) return
          noteUserUtterance(text)
          answering = id
          try {
            const result = await gemini.ask(text, {
              onDelta: (delta) => {
                if (mySeq === turnSeq) sendTurn({ type: 'text', delta })
              },
            })
            if (!result.interrupted && mySeq === turnSeq) {
              sendTurn({ type: 'done', text: result.text, costUsd: 0 })
            }
          } catch (err) {
            if (mySeq !== turnSeq) return
            const message = err instanceof Error ? err.message : String(err)
            console.error('[jarvis] gemini error:', message)
            sendTurn({ type: 'error', message })
          } finally {
            if (answering === id) answering = null
          }
        })
      }
    })

    socket.on('close', () => {
      console.log('[jarvis] client disconnected')
      gemini.close()
    })
    return
  }

  // Answer the HUD straight away rather than making it wait for the agent's
  // first turn. Refined later by the real init message.
  socket.send(
    JSON.stringify({ type: 'ready', servers: Object.keys(MCP_SERVERS) }),
  )

  /** Resolves the pending user message into the SDK's input generator. */
  let deliver = null
  let closed = false
  const inbox = []

  async function* userMessages() {
    while (!closed) {
      const text =
        inbox.shift() ??
        (await new Promise((resolve) => {
          deliver = resolve
        }))
      if (closed || text == null) return
      yield {
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
      }
    }
  }

  const send = (msg) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
  }

  /**
   * Which question the agent is currently answering.
   *
   * The stream carries no notion of a turn, so without this the client cannot
   * tell the tail of an abandoned answer from the start of the new one — it
   * attaches a listener and receives whatever is on the socket. Echoing the
   * id the client sent lets it ignore anything that is not its own, which is
   * the only reliable fix: no amount of waiting on this side changes what a
   * listener over there has already heard.
   */
  let answering = null
  let micEnabled = true
  let micModeDirty = false
  const sendTurn = (msg) => send({ ...msg, ask: answering })

  /**
   * Asking the browser for something and waiting for the answer.
   *
   * Every other tool here pushes — a panel, a blade, a retint — and never needs
   * a reply. The camera is the exception: the hardware is over there and the
   * model is here, so a frame has to come back. Correlated by id because a turn
   * can have more than one request in flight, and timed out because a browser
   * that has been closed mid-question would otherwise hang the turn until the
   * two-minute idle timer noticed.
   */
  const waiting = new Map()
  let asks = 0

  const ask = (kind, args, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      if (socket.readyState !== socket.OPEN) {
        return reject(new Error('the interface is not connected'))
      }
      const id = `q${++asks}`
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error('the interface did not answer in time'))
      }, timeoutMs)
      waiting.set(id, { resolve, timer })
      send({ type: kind, id, ...args })
    })

  /**
   * Announcing a tool on the HUD, once, and only if it actually runs.
   *
   * A tool_use block surfaces twice — as a partial stream event and again on
   * the completed assistant message — so ids are remembered. The harder part
   * is timing, because a refused tool that lights the badge, plays the sound
   * and provokes a "working on it" line, for work that never happens, reads as
   * a bug on camera.
   *
   * The SDK's order is: the block starts streaming, then canUseTool is asked,
   * then the tool runs. So nothing is known at content_block_start. Announcing
   * from inside canUseTool would know the verdict but miss tools entirely —
   * measured on this SDK, the callback is consulted only for calls the CLI
   * hasn't already settled, so a `Bash: echo` its own classifier waves through
   * never reaches us at all.
   *
   * So: announce immediately for anything decideTool permits, since those run.
   * Hold the rest, and let the tool_result settle it — a refusal comes back as
   * is_error, anything else really did execute and has earned its badge, a
   * beat late. Nothing is ever announced for work that didn't happen.
   */
  const seenTools = new Set()
  const heldTools = new Map()

  /**
   * Resolves when the turn in flight has actually finished.
   *
   * Waiting on session.interrupt() alone is not enough. It resolves when the
   * agent has been *told* to stop, not when it has, so the last tokens of the
   * abandoned answer are still on their way — and since nothing on the wire
   * identifies which question a delta belongs to, they land on the next turn's
   * listener. Measured: ask for ALPHA, interrupt, ask for BRAVO, and BRAVO's
   * answer arrives as "ALPHA\nBRAVO".
   *
   * The SDK emits exactly one `result` per turn, so that is the boundary worth
   * waiting for. Raced against a timeout because a turn that never reports one
   * must not wedge the conversation for ever — a stray word is a blemish, a
   * deadlocked assistant is not.
   */
  let settling = Promise.resolve()
  let finishTurn = null

  /**
   * Which question a deliberate interrupt is cancelling.
   *
   * The SDK has no 'cancelled' result subtype — an interrupted turn comes back
   * as error_during_execution, identical at the result to a turn that genuinely
   * broke. Recording what was cancelled tells the two apart, so a barge-in
   * stops announcing a failure that did not happen. Held as the id rather than
   * a bare flag because an interrupt that arrives with no turn in flight would
   * otherwise leave the flag standing and swallow the next real failure.
   */
  let cancelledAsk = null

  const turnFinished = () =>
    new Promise((resolve) => {
      finishTurn = resolve
    })

  /**
   * A brief pause so the abandoned turn's frames are tagged with the OLD id
   * before the new one is adopted. Short, because correctness now comes from
   * the tag rather than from the wait — this only has to cover the gap, not
   * outlast the whole turn.
   */
  const SETTLE_CAP_MS = 400

  const announceTool = (id, name) => {
    if (!name || (id && seenTools.has(id))) return
    if (id) seenTools.add(id)
    // The display tool isn't work being done, it's the HUD drawing itself —
    // announcing it would put "jarvis · display" in the tool badge and trigger
    // a "working on it" filler for something already on screen.
    if (name === 'mcp__jarvis__display') return
    // The ui_* tools are the same case one step further: retinting the
    // interface is the interface talking about itself, not work being done for
    // the user, and the badge would be describing the very thing they can see.
    if (name.startsWith('mcp__jarvis_ui__')) return
    if (decideTool(name)) return sendTurn({ type: 'tool', name })
    if (id) heldTools.set(id, name)
  }

  const settleTool = (id, failed) => {
    const name = heldTools.get(id)
    if (name === undefined) return
    heldTools.delete(id)
    if (!failed) sendTurn({ type: 'tool', name })
  }

  const session = query({
    prompt: userMessages(),
    options: {
      // Everything Claude Code has configured, plus the HUD as an in-process
      // server. The HUD's handler closes over this socket, so a `display` call
      // lands on screen directly — which is also why this object is built per
      // connection rather than once.
      mcpServers: {
        ...MCP_SERVERS,
        jarvis: displayServer(
          (panel) => send({ type: 'panel', panel }),
          (blade) => send({ type: 'blade', blade }),
          { camera: !DISABLED.has('camera') },
        ),
        // The interface controls, on the same socket. A separate key because
        // MCP tool names are `mcp__<key>__<tool>` and one key can only carry
        // one server; the underscore in it is why decideTool and announceTool
        // both name `jarvis_ui` explicitly.
        ...(DISABLED.has('interface')
          ? {}
          : { jarvis_ui: uiServer((op, args) => send({ type: 'ui', op, args })) }),
        // How a held action is released. Only useful while writes are on —
        // with them off nothing is ever held, and the tool would be a schema
        // on every turn for a situation that cannot arise.
        ...(ALLOW_WRITES ? { jarvis_consent: consentServer(claimConsent) } : {}),
        // The user's own Chrome, over the extension's native-host socket. It
        // holds no per-connection state, but it is built here with the rest so
        // the write gate is read once, at the same point as everything else.
        ...(DISABLED.has('browser')
          ? {}
          : { jarvis_chrome: chromeServer({ allowWrites: ALLOW_WRITES }) }),
        // The camera, which unlike everything else here has to ask and wait.
        ...(DISABLED.has('camera') ? {} : { jarvis_eyes: visionServer(ask) }),
        // The desktop. No round trip to the page: the bridge reads the display.
        ...(DISABLED.has('screen') ? {} : { jarvis_screen: screenServer() }),
        // The user's installed apps, launched by name.
        ...(DISABLED.has('apps') ? {} : { jarvis_apps: appsServer() }),
        // Core Windows system controls (audio, display, connectivity, media, telemetry, power).
        ...(DISABLED.has('system') ? {} : { jarvis_system: systemServer() }),
        // Tier 1 everyday friction killers (clipboard, file hygiene, Chrome profiles, routines).
        ...(DISABLED.has('friction') ? {} : { jarvis_friction: frictionServer() }),
        // Tier 2 email (IMAP/SMTP read, search, summarize, draft, send, manage).
        ...(DISABLED.has('email') ? {} : { jarvis_email: emailServer() }),
      },
      // A plain system prompt, not the claude_code preset. The preset is
      // tuned for a coding agent — verbose, file-oriented, and a large chunk
      // of input tokens on every turn. Replacing it makes the persona stick,
      // keeps answers short enough to speak, and cuts cost per turn.
      systemPrompt: SYSTEM_PROMPT,
      // Run from JARVIS's own workspace rather than the home directory. MCP
      // discovery does not depend on it — settingSources is empty and the
      // servers are passed in explicitly above — and file tools resolve
      // relative paths, and get auto-approved, only inside it.
      cwd: WORKSPACE,
      // Only the built-ins JARVIS uses. Everything else is not merely denied
      // but absent from the model's context. See builtinTools in policy.mjs.
      tools: builtinTools(ALLOW_WRITES),
      hooks: { PreToolUse: [{ hooks: [enforcePolicy] }] },
      // No filesystem settings at all. Left to its default the SDK loads
      // ~/.claude/settings.json and settings.local.json exactly as the CLI
      // does — which on a working machine means a bypassPermissions default
      // and a pile of allow-rules for Bash. Allow-rules are matched before the
      // permission callback, so decideTool below would never even be asked
      // about the tools it most needs to refuse. Empty makes this bridge the
      // only authority. It also stops the global CLAUDE.md riding along on
      // every voice turn, carrying instructions written for a coding agent
      // into a conversation that is meant to be two sentences long.
      //
      // The cost is that MCP servers stop being discovered too, which is why
      // mcpServers above passes them in by hand.
      settingSources: [],
      strictMcpConfig: !ACCOUNT_CONNECTORS,
      // Stated explicitly, and it has to be.
      //
      // With no `model` here the SDK falls back to its own default, which on
      // this machine resolved to claude-opus-4-8[1m] — not what src/config.ts
      // declares for the browser-direct path, and not anything anyone chose.
      // Normally your own `/model` preference would decide, but that lives in
      // the settings files `settingSources: []` deliberately stops loading, so
      // without this line nothing in the project has a say at all.
      model: MODEL,
      effort: EFFORT,
      maxTurns: 24,
      // Nothing resumes a JARVIS session — every socket starts a new one — so
      // the transcript the SDK writes by default is only ever a record: every
      // question, every tool result (a page JARVIS read, a mail it opened, a
      // camera frame as base64) in ~/.claude/projects, beside your own Claude
      // Code history and listed by `claude --resume`. Off unless asked for.
      persistSession: process.env.JARVIS_KEEP_TRANSCRIPTS === '1',
      // Run the agent through something else — typically a sandbox wrapper
      // (bubblewrap, firejail, sandbox-exec) that execs the real CLI with the
      // arguments it was given. The SDK's bundled CLI is used when unset.
      ...(process.env.JARVIS_CLAUDE_EXECUTABLE
        ? { pathToClaudeCodeExecutable: process.env.JARVIS_CLAUDE_EXECUTABLE }
        : {}),
      permissionMode: 'default',
      // Without this the SDK only emits whole assistant messages, and JARVIS
      // would sit silent until the entire answer was written. Partial events
      // are what let speech start on the first finished sentence.
      includePartialMessages: true,
      // Signature is (toolName, input, options) and it must return a
      // PermissionResult object. Returning a bare boolean silently denies
      // everything, with the tool name arriving undefined.
      //
      // Worth knowing: this is the second gate, not the first. Calls the CLI
      // has already settled never arrive here — its own classifier waves
      // through a `Bash: cat file` or a Read inside the working directory
      // without asking. The PreToolUse hook above is what sees those; this
      // stays so that anything the CLI does ask about is still decided here.
      canUseTool: async (toolName) => {
        const ok = decideTool(toolName)
        console.log(`[jarvis] tool ${toolName} -> ${ok ? 'allow' : 'deny'}`)
        return ok
          ? { behavior: 'allow' }
          : {
              behavior: 'deny',
              // Every word of this can end up spoken, so it carries no command
              // to read out — the persona is forbidden from saying one aloud.
              message:
                'Blocked: JARVIS is running in read-only mode and cannot take' +
                ' actions that change anything. Tell the user this action is' +
                ' unavailable until they enable write access on the machine.',
            }
      },
    },
  })

  // Pump the session's output stream to the browser for as long as it lives.
  ;(async () => {
    try {
      for await (const msg of session) {
        if (process.env.JARVIS_DEBUG === '1') {
          console.log(
            '[msg]',
            msg.type,
            msg.event?.type ?? '',
            msg.type === 'result' ? `subtype=${msg.subtype} result=${JSON.stringify(msg.result)}` : '',
            msg.type === 'assistant' ? JSON.stringify(msg.message?.content ?? msg.content) : '',
            msg.type === 'system' && msg.subtype === 'init' ? JSON.stringify(msg.mcp_servers) : '',
          )
        }

        switch (msg.type) {
          // Raw Anthropic stream events, surfaced by includePartialMessages.
          // This is the ONLY place spoken text arrives: there is no top-level
          // text_delta message in the SDK union and the 'assistant' message
          // carries no deltas either. Turn includePartialMessages off and
          // JARVIS goes completely mute.
          case 'stream_event': {
            const ev = msg.event
            if (
              ev?.type === 'content_block_delta' &&
              ev.delta?.type === 'text_delta' &&
              ev.delta.text
            ) {
              sendTurn({ type: 'text', delta: ev.delta.text })
            }
            if (
              ev?.type === 'content_block_start' &&
              ev.content_block?.type === 'tool_use'
            ) {
              announceTool(ev.content_block.id, ev.content_block.name)
            }
            break
          }

          case 'assistant': {
            // Fallback for builds that emit whole assistant messages rather
            // than partial events. Deduped against the stream_event path.
            for (const block of msg.content ?? msg.message?.content ?? []) {
              if (block.type === 'tool_use') {
                announceTool(block.id, block.name)
              }
            }
            break
          }

          case 'user': {
            // Tool results come back as a user message. This is the only place
            // a held announcement can be resolved: a refused tool arrives with
            // is_error set and stays off the HUD, anything else ran.
            const blocks = msg.message?.content
            if (!Array.isArray(blocks)) break
            for (const block of blocks) {
              if (block?.type === 'tool_result') {
                settleTool(block.tool_use_id, block.is_error === true)
              }
            }
            break
          }

          case 'result':
            // A result is not automatically a success. The error subtypes
            // carry no `result` field at all, so reporting them as 'done' with
            // empty text is indistinguishable from a turn that simply had
            // nothing to say — the HUD stops spinning and JARVIS stands there
            // silent. Say what happened instead.
            if (msg.subtype === 'success' && !msg.is_error) {
              sendTurn({
                type: 'done',
                text: msg.result ?? '',
                costUsd: msg.total_cost_usd ?? null,
              })
            } else if (msg.is_error) {
              const errText =
                typeof msg.result === 'string' && msg.result
                  ? msg.result
                  : RESULT_FAILURES[msg.subtype] ?? RESULT_FAILURES.default
              console.error('[jarvis] turn error:', errText)
              sendTurn({ type: 'error', message: errText })
            } else if (cancelledAsk !== null && cancelledAsk === answering) {
              // Cancelled on purpose. The client bumps its turn counter before
              // interrupting, so it is already discarding anything tagged with
              // this id — sending an error would be a message nobody reads,
              // and logging one puts a failure in the log for a feature that
              // worked.
              console.log('[jarvis] turn interrupted')
            } else {
              console.error(
                `[jarvis] turn failed: ${msg.subtype}`,
                msg.errors ?? '',
              )
              sendTurn({
                type: 'error',
                message: RESULT_FAILURES[msg.subtype] ?? RESULT_FAILURES.default,
              })
            }
            cancelledAsk = null
            // Whatever was waiting on this turn to finish can go now. This is
            // the only place a turn is genuinely over.
            finishTurn?.()
            finishTurn = null
            // One turn's tool ids are never referred to again, and these
            // otherwise grow for as long as the socket is open.
            seenTools.clear()
            heldTools.clear()
            break

          case 'system':
            if (msg.subtype === 'init') {
              // Servers report 'pending' until first use — they connect
              // lazily — so only drop the ones that are actually unusable.
              const usable = (msg.mcp_servers ?? [])
                .filter((s) => s.status !== 'needs-auth' && s.status !== 'failed')
                .map((s) => s.name)
              send({ type: 'ready', servers: usable })
              console.log(`[jarvis] ${usable.length} MCP servers available`)
            }
            break
        }
      }
    } catch (err) {
      console.error('[jarvis] session error:', err)
      send({ type: 'error', message: String(err?.message ?? err) })
      // The stream is finished either way — nothing will ever be read from it
      // again. Leaving the socket open would leave the client believing it has
      // a working bridge, and every later question would hang for ever waiting
      // on a pump that has already stopped. Close it so it reconnects.
      closed = true
      deliver?.(null)
      session.close?.()
      socket.close()
    }
  })()

  socket.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }

    if (msg.type === 'input_mode' && typeof msg.micEnabled === 'boolean') {
      if (micEnabled !== msg.micEnabled) {
        micEnabled = msg.micEnabled
        micModeDirty = true
      }
      console.log(
        `[jarvis] input mode: microphone ${micEnabled ? 'ON (voice + text)' : 'OFF (text-only)'}`,
      )
      return
    }

    if (msg.type === 'ask' && typeof msg.text === 'string') {
      /**
       * Queued behind any interrupt that is still settling.
       *
       * A barge-in is two messages in quick succession — interrupt, then the
       * new question — and session.interrupt() is asynchronous. Delivering the
       * question the instant it arrives means the agent can still be winding
       * down the previous turn, so its last tokens are emitted after the new
       * one has begun and land on the new turn's listener. Measured: ask "one",
       * interrupt, ask "two", and the answer to "two" comes back as "One."
       *
       * Waiting costs nothing when nothing is interrupting — the chain is an
       * already-resolved promise — and removes the cross-talk when there is.
       */
      const rawText = msg.text
      const id = typeof msg.id === 'string' ? msg.id : null
      // Their own words are the only thing that can release a held action.
      noteUserUtterance(rawText)
      let deliveredText = rawText
      if (!micEnabled) {
        deliveredText =
          `[Input mode: Microphone is OFF — text-only mode, no sound/voice inputs will be received. Reply assuming typed text only.]\n${rawText}`
        micModeDirty = false
      } else if (micModeDirty) {
        deliveredText = `[Input mode: Microphone is back ON — voice and text inputs active.]\n${rawText}`
        micModeDirty = false
      }
      void settling.then(() => {
        answering = id
        if (deliver) {
          const resolve = deliver
          deliver = null
          resolve(deliveredText)
        } else {
          inbox.push(deliveredText)
        }
      })
    }

    if (msg.type === 'reply' && typeof msg.id === 'string') {
      const slot = waiting.get(msg.id)
      if (slot) {
        waiting.delete(msg.id)
        clearTimeout(slot.timer)
        slot.resolve(msg)
      }
    }

    if (msg.type === 'interrupt') {
      // Marks the turn in flight as cancelled on purpose, so the failed result
      // it is about to produce is not reported as a fault.
      cancelledAsk = answering
      // Held so the next question can wait for it rather than racing it.
      const stopped = turnFinished()
      settling = Promise.resolve(session.interrupt?.())
        .catch(() => {})
        .then(() =>
          Promise.race([
            stopped,
            new Promise((r) => setTimeout(r, SETTLE_CAP_MS)),
          ]),
        )
    }
  })

  socket.on('close', () => {
    console.log('[jarvis] client disconnected')
    closed = true
    deliver?.(null)
    session.close?.()
  })
})
