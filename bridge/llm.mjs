/**
 * Lightweight, zero-dependency streaming LLM client for Google Gemini
 * using Node's built-in fetch + SSE, with multi-round function calling.
 */

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite'
export const DEFAULT_GEMINI_STT_MODEL = 'gemini-3.5-flash-lite'
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b'
export const DEFAULT_GROQ_STT_MODEL = 'whisper-large-v3-turbo'
export const DEFAULT_OPENROUTER_MODEL = 'google/gemini-2.5-flash'
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat'
const MAX_TOOL_ROUNDS = 6

export function geminiKey() {
  return (
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim() ||
    null
  )
}

export function groqKey() {
  return process.env.GROQ_API_KEY?.trim() || null
}

export function openrouterKey() {
  return process.env.OPENROUTER_API_KEY?.trim() || null
}

export function deepseekKey() {
  return process.env.DEEPSEEK_API_KEY?.trim() || null
}

export function geminiModel() {
  return process.env.JARVIS_GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL
}

export function geminiSttModel() {
  return process.env.JARVIS_GEMINI_STT_MODEL?.trim() || DEFAULT_GEMINI_STT_MODEL
}

export function groqModel() {
  return process.env.JARVIS_GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL
}

export function groqSttModel() {
  return process.env.JARVIS_GROQ_STT_MODEL?.trim() || DEFAULT_GROQ_STT_MODEL
}

export function openrouterModel() {
  return process.env.JARVIS_OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL
}

export function deepseekModel() {
  return process.env.JARVIS_DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL
}

function buildLiveSystemPrompt(systemPrompt, getInputMode, lastSeenMicRef) {
  const now = new Date()
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  const liveNow = now.toLocaleString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  })
  const mode = typeof getInputMode === 'function' ? getInputMode() : null
  const micEnabled = mode ? mode.micEnabled !== false : true
  const modeChanged = lastSeenMicRef.value !== null && lastSeenMicRef.value !== micEnabled
  lastSeenMicRef.value = micEnabled

  const inputModeSection = micEnabled
    ? `INPUT MODE: MICROPHONE IS ON (VOICE + TEXT). The user can speak to you via microphone or type in Rika Terminal.${
        modeChanged ? ' (The user just turned the microphone back ON.)' : ''
      }\n`
    : `INPUT MODE: MICROPHONE IS OFF (TEXT-ONLY MODE). The user has turned their microphone OFF (for example, people are around them) and is communicating with you strictly via typed text in Rika Terminal — you will ONLY receive typed text and NO sound/voice inputs until they turn the microphone back on.${
        modeChanged ? ' (The user just turned the microphone OFF.)' : ''
      } Do NOT ask them to "say" something or speak aloud; refer to typing or replying in text instead (e.g. "type yes" / "just reply here").\n`

  return (
    `${systemPrompt}\nCURRENT LOCAL DATE & TIME (authoritative OS clock): ` +
    `${liveNow} (${tz}). Always trust this exact date, day of week, and time — never guess or invent another date/time.\n` +
    inputModeSection
  )
}

function extractToolText(out) {
  if (typeof out?.text === 'string') return out.text
  if (Array.isArray(out?.content)) {
    return out.content
      .map((c) => (typeof c?.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return String(out ?? '')
}

const WHISPER_SILENCE_HALLUCINATIONS = new Set([
  'thank you',
  'thank you.',
  'thanks for watching',
  'thanks for watching.',
  'you',
  'you.',
  'bye',
  'bye.',
  'subtitle',
  'subtitles',
  'rika',
  'rika.',
])

/**
 * Transcribe a short audio segment using Groq's ultra-fast Whisper API
 * (`whisper-large-v3-turbo`). Much cleaner and faster than general chat-model
 * audio transcription, and included in Groq's free tier.
 */
export async function transcribeAudioWithGroq(audioBuffer, mimeType = 'audio/webm') {
  const key = groqKey()
  if (!key) {
    throw new Error('Missing GROQ_API_KEY')
  }
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm'
  const ext = cleanMime.includes('ogg')
    ? 'ogg'
    : cleanMime.includes('mp4') || cleanMime.includes('mpeg')
      ? 'mp4'
      : cleanMime.includes('wav')
        ? 'wav'
        : 'webm'

  const form = new FormData()
  form.append('model', groqSttModel())
  form.append('file', new Blob([audioBuffer], { type: cleanMime }), `speech.${ext}`)
  form.append('language', 'en')
  form.append('temperature', '0')
  form.append('response_format', 'verbose_json')
  form.append('prompt', 'Hey Rika. Rika, help me with my laptop. Natural Indian English speech.')

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(12_000),
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => `HTTP ${res.status}`)
    throw new Error(`Groq STT failed (${res.status}): ${detail.slice(0, 200)}`)
  }

  const data = await res.json()
  const segments = Array.isArray(data?.segments) ? data.segments : []
  if (segments.length && segments.every((s) => Number(s?.no_speech_prob ?? 0) > 0.78)) {
    return ''
  }
  const raw = String(data?.text ?? '').trim()
  if (!raw) return ''
  const avgNoSpeech = segments.length
    ? segments.reduce((a, s) => a + Number(s?.no_speech_prob ?? 0), 0) / segments.length
    : 0
  if (avgNoSpeech > 0.55 && WHISPER_SILENCE_HALLUCINATIONS.has(raw.toLowerCase())) {
    return ''
  }
  return raw
}

/**
 * Transcribe a short audio segment using Gemini's native multimodal audio
 * understanding. Used by /stt when no Groq or ElevenLabs key is configured.
 */
export async function transcribeAudioWithGemini(audioBuffer, mimeType = 'audio/webm') {
  const key = geminiKey()
  if (!key) {
    throw new Error('Missing GEMINI_API_KEY')
  }
  const model = geminiSttModel()
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm'
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent` +
    `?key=${encodeURIComponent(key)}`

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(12_000),
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: cleanMime,
                data: audioBuffer.toString('base64'),
              },
            },
            {
              text:
                'You are a strict speech-to-text transcriber for an English-speaking user in India. ' +
                'Transcribe ONLY clear, close-mic human speech spoken directly to the microphone in English ' +
                '(or occasional Hinglish words). NEVER output Spanish or other unrelated languages. ' +
                'The speaker may address their assistant "Rika" (sometimes pronounced Reeka or Rica) — ' +
                'when you hear that name, transcribe it as "Rika". ' +
                'If the audio contains only silence, room hum, background TV/conversation, distant voices, ' +
                'music, clicks, or faint unintelligible mumble, return an empty string "". ' +
                'Never invent, guess, or continue a conversation. Return only the exact words spoken, with no timestamps or labels.',
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 120,
      },
    }),
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => `HTTP ${res.status}`)
    throw new Error(`Gemini STT failed (${res.status}): ${detail.slice(0, 200)}`)
  }

  const data = await res.json()
  const parts = data?.candidates?.[0]?.content?.parts ?? []
  const raw = parts
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim()
  // Gemini occasionally emits bare timestamps like "00:00" on near-silent clips.
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(raw)) return ''
  return raw
}

/**
 * Create a multi-turn Gemini conversation session for one WebSocket client.
 * Mirrors the minimal turn/interrupt shape the bridge needs, and supports
 * Gemini function calling (`tools` + `onToolCall`).
 */
export function createGeminiSession({
  systemPrompt,
  tools = [],
  onToolCall = null,
  getInputMode = null,
}) {
  const history = []
  let activeController = null
  let lastSeenMic = null

  async function streamOnce(url, body, controller, onDelta) {
    // Per-request / per-chunk idle watchdog so a stalled upstream never wedges
    // the WebSocket turn queue forever.
    const watchdog = new AbortController()
    let timedOut = false
    let timer = setTimeout(() => {
      timedOut = true
      watchdog.abort()
    }, 25_000)
    const bumpWatchdog = (ms = 20_000) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        watchdog.abort()
      }, ms)
    }
    const signal = AbortSignal.any([controller.signal, watchdog.signal])

    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify(body),
      })
    } catch (err) {
      clearTimeout(timer)
      if (controller.signal.aborted) {
        return { text: '', modelParts: [], functionCalls: [], interrupted: true }
      }
      if (timedOut) {
        throw new Error('Gemini API timed out waiting for a response.')
      }
      throw new Error(`Could not reach Gemini API: ${err?.message ?? err}`)
    }

    if (!res.ok) {
      clearTimeout(timer)
      let detail = `HTTP ${res.status}`
      try {
        const j = await res.json()
        if (j?.error?.message) detail = j.error.message
      } catch {
        try {
          const t = await res.text()
          if (t) detail = t.slice(0, 200)
        } catch {
          /* ignore */
        }
      }
      if (res.status === 429) {
        throw new Error(`Gemini free-tier rate limit hit: ${detail}`)
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Gemini API key rejected: ${detail}`)
      }
      if (res.status === 400) {
        throw new Error(`Gemini request rejected (400): ${detail}`)
      }
      throw new Error(`Gemini API error (${res.status}): ${detail}`)
    }

    let text = ''
    let buffer = ''
    const modelParts = []
    const functionCalls = []
    const decoder = new TextDecoder()

    const processLine = (line) => {
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      let data
      try {
        data = JSON.parse(payload)
      } catch {
        return
      }
      const parts = data?.candidates?.[0]?.content?.parts
      if (!Array.isArray(parts)) return
      for (const part of parts) {
        if (part?.thought) continue
        if (part?.functionCall && typeof part.functionCall.name === 'string') {
          // Preserve the exact part (including any thoughtSignature required by Gemini 2.5/3.x).
          modelParts.push(part)
          functionCalls.push(part.functionCall)
          continue
        }
        if (typeof part?.text === 'string' && part.text) {
          text += part.text
          modelParts.push({ text: part.text })
          onDelta(part.text)
        }
      }
    }

    try {
      for await (const rawChunk of res.body) {
        bumpWatchdog()
        buffer += decoder.decode(rawChunk, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) processLine(line)
      }
      buffer += decoder.decode()
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) processLine(line)
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return { text, modelParts, functionCalls, interrupted: true }
      }
      if (timedOut) {
        throw new Error('Gemini stream timed out mid-response.')
      }
      throw new Error(`Gemini stream interrupted: ${err?.message ?? err}`)
    } finally {
      clearTimeout(timer)
    }

    return { text, modelParts, functionCalls, interrupted: false }
  }

  return {
    /**
     * Stream one assistant reply (potentially across multiple tool-calling rounds).
     * Calls `onDelta(text)` as chunks arrive and resolves with the full assistant text.
     */
    async ask(userText, { onDelta }) {
      const key = geminiKey()
      if (!key) {
        throw new Error(
          'Missing GEMINI_API_KEY. Paste your free key from aistudio.google.com/apikey into .env.local and restart Rika.',
        )
      }

      const model = geminiModel()
      const controller = new AbortController()
      activeController = controller

      const urlFor = (m) =>
        `https://generativelanguage.googleapis.com/v1beta/models/` +
        `${encodeURIComponent(m)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`

      const turnContents = [
        ...history,
        { role: 'user', parts: [{ text: userText }] },
      ]

      let fullText = ''
      let interrupted = false
      const toolNotes = []

      const now = new Date()
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
      const liveNow = now.toLocaleString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      })
      const mode = typeof getInputMode === 'function' ? getInputMode() : null
      const micEnabled = mode ? mode.micEnabled !== false : true
      const modeChanged = lastSeenMic !== null && lastSeenMic !== micEnabled
      lastSeenMic = micEnabled

      const inputModeSection = micEnabled
        ? `INPUT MODE: MICROPHONE IS ON (VOICE + TEXT). The user can speak to you via microphone or type in Rika Terminal.${
            modeChanged ? ' (The user just turned the microphone back ON.)' : ''
          }\n`
        : `INPUT MODE: MICROPHONE IS OFF (TEXT-ONLY MODE). The user has turned their microphone OFF (for example, people are around them) and is communicating with you strictly via typed text in Rika Terminal — you will ONLY receive typed text and NO sound/voice inputs until they turn the microphone back on.${
            modeChanged ? ' (The user just turned the microphone OFF.)' : ''
          } Do NOT ask them to "say" something or speak aloud; refer to typing or replying in text instead (e.g. "type yes" / "just reply here").\n`

      const liveSystemPrompt =
        `${systemPrompt}\nCURRENT LOCAL DATE & TIME (authoritative OS clock): ` +
        `${liveNow} (${tz}). Always trust this exact date, day of week, and time — never guess or invent another date/time.\n` +
        inputModeSection

      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const body = {
            systemInstruction: { parts: [{ text: liveSystemPrompt }] },
            contents: turnContents,
            generationConfig: {
              temperature: 0.7,
              // Generous budget so Gemini 2.5/3.x thinking tokens never starve spoken text.
              maxOutputTokens: 1536,
            },
          }
          if (tools.length > 0 && onToolCall) {
            body.tools = [{ functionDeclarations: tools }]
          }

          let step
          try {
            step = await streamOnce(urlFor(model), body, controller, onDelta)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            const retryable =
              model !== DEFAULT_GEMINI_MODEL &&
              /(503|429|rate limit|high demand|timed out)/i.test(msg)
            if (!retryable || controller.signal.aborted) throw err
            console.warn(
              `[jarvis] ${model} unavailable (${msg.slice(0, 80)}) — falling back to ${DEFAULT_GEMINI_MODEL}`,
            )
            step = await streamOnce(urlFor(DEFAULT_GEMINI_MODEL), body, controller, onDelta)
          }
          fullText += step.text
          if (step.interrupted) {
            interrupted = true
            break
          }

          if (!step.functionCalls.length || !onToolCall) {
            break
          }

          // Append the model's functionCall turn, execute each call, and send back responses.
          turnContents.push({ role: 'model', parts: step.modelParts })
          const responseParts = []
          for (const fc of step.functionCalls) {
            if (controller.signal.aborted) {
              interrupted = true
              break
            }
            let out
            try {
              out = await onToolCall(fc.name, fc.args ?? {})
            } catch (err) {
              out = { isError: true, text: err instanceof Error ? err.message : String(err) }
            }
            // Accept both { text } and MCP-shaped { content: [{ type:'text', text }] }.
            const resultText =
              typeof out?.text === 'string'
                ? out.text
                : Array.isArray(out?.content)
                  ? out.content
                      .map((c) => (typeof c?.text === 'string' ? c.text : ''))
                      .filter(Boolean)
                      .join('\n')
                  : String(out ?? '')
            toolNotes.push(`${fc.name}(${JSON.stringify(fc.args ?? {})}) -> ${resultText.slice(0, 160)}`)
            responseParts.push({
              functionResponse: {
                name: fc.name,
                response: {
                  ok: !out?.isError,
                  result: resultText,
                },
              },
            })
          }
          if (interrupted) break
          turnContents.push({ role: 'user', parts: responseParts })
        }
      } finally {
        if (activeController === controller) activeController = null
      }

      if (!interrupted && !fullText.trim()) {
        // Never leave Rika completely mute if thinking tokens or MAX_TOOL_ROUNDS
        // ended a turn with zero spoken text.
        const fallback = toolNotes.length
          ? 'Done.'
          : "I didn't get a response back. Want me to try again?"
        fullText = fallback
        onDelta(fallback)
      }

      if (!interrupted && fullText.trim()) {
        history.push({ role: 'user', parts: [{ text: userText }] })
        const modelSummary = toolNotes.length
          ? `[Tools used: ${toolNotes.join('; ')}]\n${fullText}`
          : fullText
        history.push({ role: 'model', parts: [{ text: modelSummary }] })
        // Keep last 40 messages (20 exchanges) so context stays fast.
        if (history.length > 40) history.splice(0, history.length - 40)
      }

      return { text: fullText, interrupted }
    },

    interrupt() {
      try {
        activeController?.abort()
      } catch {
        /* ignore */
      }
      activeController = null
    },

    close() {
      this.interrupt()
      history.length = 0
    },
  }
}

/**
 * Convert Gemini-style UPPERCASE schema types (`OBJECT`, `STRING`, `ARRAY`, …)
 * into standard lowercase JSON Schema for OpenAI-compatible providers
 * (Groq, OpenRouter, DeepSeek).
 */
export function toOpenAITools(geminiDeclarations = []) {
  const convertSchema = (node) => {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(convertSchema)
    const out = {}
    for (const [k, v] of Object.entries(node)) {
      if (k === 'type' && typeof v === 'string') {
        out[k] = v.toLowerCase()
      } else {
        out[k] = convertSchema(v)
      }
    }
    return out
  }
  return geminiDeclarations.map((decl) => ({
    type: 'function',
    function: {
      name: decl.name,
      description: decl.description ?? '',
      parameters: convertSchema(decl.parameters ?? { type: 'object', properties: {} }),
    },
  }))
}

const OPENAI_COMPAT_PROVIDERS = {
  groq: {
    label: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    getKey: groqKey,
    getModel: groqModel,
    envHint: 'GROQ_API_KEY (free at console.groq.com/keys)',
  },
  openrouter: {
    label: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    getKey: openrouterKey,
    getModel: openrouterModel,
    envHint: 'OPENROUTER_API_KEY (prepaid wallet at openrouter.ai/keys)',
    extraHeaders: {
      'HTTP-Referer': 'http://localhost:5173',
      'X-Title': 'Rika',
    },
  },
  deepseek: {
    label: 'DeepSeek',
    url: 'https://api.deepseek.com/chat/completions',
    getKey: deepseekKey,
    getModel: deepseekModel,
    envHint: 'DEEPSEEK_API_KEY (prepaid wallet at platform.deepseek.com)',
  },
}

/**
 * Streaming, multi-round tool-calling LLM session for OpenAI-compatible
 * prepaid/free providers: `groq`, `openrouter`, and `deepseek`.
 */
export function createOpenAICompatSession({
  provider = 'groq',
  systemPrompt,
  tools = [],
  onToolCall = null,
  getInputMode = null,
}) {
  const cfg = OPENAI_COMPAT_PROVIDERS[provider] ?? OPENAI_COMPAT_PROVIDERS.groq
  const openAiTools = toOpenAITools(tools)
  const history = []
  let activeController = null
  const lastSeenMicRef = { value: null }

  async function streamOnce(body, key, controller, onDelta) {
    const watchdog = new AbortController()
    let timedOut = false
    let timer = setTimeout(() => {
      timedOut = true
      watchdog.abort()
    }, 25_000)
    const bumpWatchdog = (ms = 20_000) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        watchdog.abort()
      }, ms)
    }
    const signal = AbortSignal.any([controller.signal, watchdog.signal])

    let res
    try {
      res = await fetch(cfg.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          ...(cfg.extraHeaders ?? {}),
        },
        signal,
        body: JSON.stringify(body),
      })
    } catch (err) {
      clearTimeout(timer)
      if (controller.signal.aborted) {
        return { text: '', toolCalls: [], interrupted: true }
      }
      if (timedOut) {
        throw new Error(`${cfg.label} API timed out waiting for a response.`)
      }
      throw new Error(`Could not reach ${cfg.label} API: ${err?.message ?? err}`)
    }

    if (!res.ok) {
      clearTimeout(timer)
      let detail = `HTTP ${res.status}`
      try {
        const j = await res.json()
        if (j?.error?.message) detail = j.error.message
      } catch {
        try {
          const t = await res.text()
          if (t) detail = t.slice(0, 200)
        } catch {
          /* ignore */
        }
      }
      if (res.status === 429) {
        throw new Error(`${cfg.label} rate limit hit: ${detail}`)
      }
      if (res.status === 402) {
        throw new Error(`${cfg.label} prepaid balance is empty: ${detail}`)
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`${cfg.label} API key rejected: ${detail}`)
      }
      throw new Error(`${cfg.label} API error (${res.status}): ${detail}`)
    }

    let text = ''
    let buffer = ''
    const byIndex = new Map()
    const decoder = new TextDecoder()

    const processLine = (line) => {
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      let data
      try {
        data = JSON.parse(payload)
      } catch {
        return
      }
      const delta = data?.choices?.[0]?.delta
      if (!delta) return
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content
        onDelta(delta.content)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          let slot = byIndex.get(idx)
          if (!slot) {
            slot = { id: tc.id || `call_${idx}`, name: '', arguments: '' }
            byIndex.set(idx, slot)
          }
          if (tc.id) slot.id = tc.id
          if (tc.function?.name) slot.name += tc.function.name
          if (tc.function?.arguments) slot.arguments += tc.function.arguments
        }
      }
    }

    try {
      for await (const rawChunk of res.body) {
        bumpWatchdog()
        buffer += decoder.decode(rawChunk, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) processLine(line)
      }
      buffer += decoder.decode()
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) processLine(line)
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return { text, toolCalls: [], interrupted: true }
      }
      if (timedOut) {
        throw new Error(`${cfg.label} stream timed out mid-response.`)
      }
      throw new Error(`${cfg.label} stream interrupted: ${err?.message ?? err}`)
    } finally {
      clearTimeout(timer)
    }

    const toolCalls = [...byIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((v) => v.name)

    return { text, toolCalls, interrupted: false }
  }

  return {
    async ask(userText, { onDelta }) {
      const key = cfg.getKey()
      if (!key) {
        throw new Error(`Missing ${cfg.envHint}. Add it to .env.local and restart Rika.`)
      }
      const model = cfg.getModel()
      const controller = new AbortController()
      activeController = controller

      const liveSystemPrompt = buildLiveSystemPrompt(systemPrompt, getInputMode, lastSeenMicRef)
      const messages = [
        { role: 'system', content: liveSystemPrompt },
        ...history,
        { role: 'user', content: userText },
      ]

      let fullText = ''
      let interrupted = false
      const toolNotes = []

      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const body = {
            model,
            messages,
            stream: true,
            temperature: 0.7,
            max_tokens: 1024,
          }
          if (openAiTools.length > 0 && onToolCall) {
            body.tools = openAiTools
            body.tool_choice = 'auto'
          }

          const step = await streamOnce(body, key, controller, onDelta)
          fullText += step.text
          if (step.interrupted) {
            interrupted = true
            break
          }
          if (!step.toolCalls.length || !onToolCall) break

          messages.push({
            role: 'assistant',
            content: step.text || null,
            tool_calls: step.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments || '{}' },
            })),
          })

          for (const tc of step.toolCalls) {
            if (controller.signal.aborted) {
              interrupted = true
              break
            }
            let parsedArgs = {}
            try {
              parsedArgs = tc.arguments ? JSON.parse(tc.arguments) : {}
            } catch {
              parsedArgs = {}
            }
            let out
            try {
              out = await onToolCall(tc.name, parsedArgs)
            } catch (err) {
              out = { isError: true, text: err instanceof Error ? err.message : String(err) }
            }
            const resultText = extractToolText(out)
            toolNotes.push(`${tc.name}(${JSON.stringify(parsedArgs)}) -> ${resultText.slice(0, 160)}`)
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify({ ok: !out?.isError, result: resultText }),
            })
          }
          if (interrupted) break
        }
      } finally {
        if (activeController === controller) activeController = null
      }

      if (!interrupted && !fullText.trim()) {
        const fallback = toolNotes.length
          ? 'Done.'
          : `I didn't get a response back from ${cfg.label}. Want me to try again?`
        fullText = fallback
        onDelta(fallback)
      }

      if (!interrupted && fullText.trim()) {
        history.push({ role: 'user', content: userText })
        const modelSummary = toolNotes.length
          ? `[Tools used: ${toolNotes.join('; ')}]\n${fullText}`
          : fullText
        history.push({ role: 'assistant', content: modelSummary })
        if (history.length > 40) history.splice(0, history.length - 40)
      }

      return { text: fullText, interrupted }
    },

    interrupt() {
      try {
        activeController?.abort()
      } catch {
        /* ignore */
      }
      activeController = null
    },

    close() {
      this.interrupt()
      history.length = 0
    },
  }
}
