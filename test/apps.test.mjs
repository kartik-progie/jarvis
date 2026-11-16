import test from 'node:test'
import assert from 'node:assert/strict'
import { rank } from '../bridge/apps.mjs'

const apps = [
  { name: 'Google Chrome', id: 'Chrome' },
  { name: 'YouTube', id: 'Chrome._crx_a' },
  { name: 'ChatGPT Classic', id: 'OpenAI.ChatGPT' },
  { name: 'Spotify', id: 'SpotifyAB.SpotifyMusic!Spotify' },
  { name: 'Claude', id: 'Anthropic.Claude!Claude' },
  { name: 'Brave', id: 'Brave.X' },
  { name: 'Brave Uninstall', id: 'Brave.U' },
  { name: 'Visual Studio Code', id: 'VSCode' },
]

const names = (q) => rank(apps, q).map((a) => a.name)

test('matches the way people say app names', () => {
  assert.deepEqual(names('spotify'), ['Spotify'])
  assert.deepEqual(names('the Spotify app'), ['Spotify'])
  assert.deepEqual(names('chrome'), ['Google Chrome'])
  assert.deepEqual(names('chat gpt'), ['ChatGPT Classic'])
  assert.deepEqual(names('vs code'), [])
  assert.deepEqual(names('visual studio code'), ['Visual Studio Code'])
})

test('prefers the plain app over its siblings, and returns nothing for strangers', () => {
  assert.deepEqual(names('brave'), ['Brave'])
  assert.deepEqual(names('photoshop'), [])
  assert.deepEqual(names('   '), [])
})
