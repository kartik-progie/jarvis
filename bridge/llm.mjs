/**
 * Lightweight, zero-dependency streaming LLM client for Google Gemini
 * using Node's built-in fetch + SSE, with multi-round function calling.
 */

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite'
const MAX_TOOL_ROUNDS = 6

export function geminiKey() {
  return (
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim() ||
    null
  )
}

export function geminiModel() {
  return process.env.JARVIS_GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL
}

/**
 * Transcribe a short audio segment using Gemini's native multimodal audio
 * understanding. Used by /stt when no ElevenLabs key is configured.
 */
export async function transcribeAudioWithGemini(audioBuffer, mimeType = 'audio/webm') {
  const key = geminiKey()
  if (!key) {
    throw new Error('Missing GEMINI_API_KEY')
  }
  const model = geminiModel()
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
}) {
  const history = []
  let activeController = null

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

      const url =
        `https://generativelanguage.googleapis.com/v1beta/models/` +
        `${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`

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
      const liveSystemPrompt =
        `${systemPrompt}\nCURRENT LOCAL DATE & TIME (authoritative OS clock): ` +
        `${liveNow} (${tz}). Always trust this exact date, day of week, and time — never guess or invent another date/time.\n`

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

          const step = await streamOnce(url, body, controller, onDelta)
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
