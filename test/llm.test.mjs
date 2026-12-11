import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createGeminiSession,
  createOpenAICompatSession,
  toOpenAITools,
  transcribeAudioWithGroq,
} from '../bridge/llm.mjs'

function sseResponse(events) {
  const chunks = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`)
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('createGeminiSession executes multi-round function calls and preserves thoughtSignature', async () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'test-key'

  const requests = []
  let callIndex = 0
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    callIndex += 1
    if (callIndex === 1) {
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: { name: 'system_volume', args: { action: 'set', level: 40 } },
                    thoughtSignature: 'sig-abc-123',
                  },
                ],
              },
            },
          ],
        },
      ])
    }
    return sseResponse([
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Volume is at forty percent.' }],
            },
          },
        ],
      },
    ])
  }

  try {
    const toolCalls = []
    const deltas = []
    const session = createGeminiSession({
      systemPrompt: 'Test persona',
      tools: [
        {
          name: 'system_volume',
          description: 'Control volume',
          parameters: { type: 'OBJECT', properties: { action: { type: 'STRING' } } },
        },
      ],
      onToolCall: async (name, args) => {
        toolCalls.push({ name, args })
        return { isError: false, text: 'Volume set to 40 percent.' }
      },
    })

    const res = await session.ask('Set volume to 40', {
      onDelta: (d) => deltas.push(d),
    })

    assert.equal(res.interrupted, false)
    assert.equal(res.text, 'Volume is at forty percent.')
    assert.deepEqual(deltas, ['Volume is at forty percent.'])
    assert.deepEqual(toolCalls, [{ name: 'system_volume', args: { action: 'set', level: 40 } }])
    assert.equal(requests.length, 2)
    // Verify thoughtSignature and functionResponse were round-tripped cleanly.
    const secondContents = requests[1].contents
    assert.equal(secondContents[1].parts[0].thoughtSignature, 'sig-abc-123')
    assert.equal(secondContents[2].parts[0].functionResponse.name, 'system_volume')
    assert.equal(secondContents[2].parts[0].functionResponse.response.ok, true)
  } finally {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = originalKey
  }
})

test('createGeminiSession injects live microphone / text-only input mode into systemInstruction', async () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'test-key'

  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return sseResponse([
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Got it.' }],
            },
          },
        ],
      },
    ])
  }

  try {
    let micEnabled = false
    const session = createGeminiSession({
      systemPrompt: 'Test persona',
      getInputMode: () => ({ micEnabled }),
    })

    await session.ask('Hey Rika', { onDelta: () => {} })
    const offInstruction = requests[0].systemInstruction.parts[0].text
    assert.match(offInstruction, /MICROPHONE IS OFF \(TEXT-ONLY MODE\)/)
    assert.match(offInstruction, /NO sound\/voice inputs/)

    micEnabled = true
    await session.ask('Back in my room', { onDelta: () => {} })
    const onInstruction = requests[1].systemInstruction.parts[0].text
    assert.match(onInstruction, /MICROPHONE IS ON \(VOICE \+ TEXT\)/)
    assert.match(onInstruction, /just turned the microphone back ON/)
  } finally {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = originalKey
  }
})

test('toOpenAITools converts Gemini UPPERCASE types to lowercase JSON Schema', () => {
  const out = toOpenAITools([
    {
      name: 'system_volume',
      description: 'Control volume',
      parameters: {
        type: 'OBJECT',
        properties: {
          level: { type: 'INTEGER' },
          tags: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['level'],
      },
    },
  ])
  assert.equal(out[0].type, 'function')
  assert.equal(out[0].function.parameters.type, 'object')
  assert.equal(out[0].function.parameters.properties.level.type, 'integer')
  assert.equal(out[0].function.parameters.properties.tags.items.type, 'string')
})

test('createOpenAICompatSession streams multi-round tool calls for Groq/OpenRouter', async () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.GROQ_API_KEY
  process.env.GROQ_API_KEY = 'gsk_test'

  const requests = []
  let callIndex = 0
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    callIndex += 1
    if (callIndex === 1) {
      return sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    function: { name: 'system_volume', arguments: '{"action":"set",' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"level":35}' } }],
              },
            },
          ],
        },
      ])
    }
    return sseResponse([
      { choices: [{ delta: { content: 'Volume set ' } }] },
      { choices: [{ delta: { content: 'to thirty five.' } }] },
    ])
  }

  try {
    const toolCalls = []
    const deltas = []
    const session = createOpenAICompatSession({
      provider: 'groq',
      systemPrompt: 'Test persona',
      tools: [
        {
          name: 'system_volume',
          description: 'Control volume',
          parameters: { type: 'OBJECT', properties: { action: { type: 'STRING' } } },
        },
      ],
      onToolCall: async (name, args) => {
        toolCalls.push({ name, args })
        return { isError: false, text: 'Volume is now 35%.' }
      },
    })

    const res = await session.ask('Set volume to 35', {
      onDelta: (d) => deltas.push(d),
    })

    assert.equal(res.interrupted, false)
    assert.equal(res.text, 'Volume set to thirty five.')
    assert.deepEqual(deltas, ['Volume set ', 'to thirty five.'])
    assert.deepEqual(toolCalls, [{ name: 'system_volume', args: { action: 'set', level: 35 } }])
    assert.equal(requests.length, 2)
    assert.equal(requests[1].messages.at(-1).role, 'tool')
    assert.equal(requests[1].messages.at(-1).tool_call_id, 'call_1')
  } finally {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.GROQ_API_KEY
    else process.env.GROQ_API_KEY = originalKey
  }
})

test('transcribeAudioWithGroq filters high-no-speech hallucinations', async () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.GROQ_API_KEY
  process.env.GROQ_API_KEY = 'gsk_test'

  let mode = 'silence'
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify(
        mode === 'silence'
          ? { text: 'Thank you.', segments: [{ no_speech_prob: 0.92 }] }
          : { text: 'Hey Rika, check my email.', segments: [{ no_speech_prob: 0.04 }] },
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )

  try {
    assert.equal(await transcribeAudioWithGroq(Buffer.from('fake'), 'audio/webm'), '')
    mode = 'speech'
    assert.equal(
      await transcribeAudioWithGroq(Buffer.from('fake'), 'audio/webm'),
      'Hey Rika, check my email.',
    )
  } finally {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.GROQ_API_KEY
    else process.env.GROQ_API_KEY = originalKey
  }
})
