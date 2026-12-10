import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGeminiSession } from '../bridge/llm.mjs'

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
