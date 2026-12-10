import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import {
  DEFAULT_ROUTINES,
  FRICTION_READ_TOOLS,
  FRICTION_WRITE_TOOLS,
  categorizeFileExtension,
  createFrictionToolkit,
  isScreenshotFilename,
  matchChromeProfile,
  parseChromeProfiles,
  resolveSafeUserFolder,
  sanitizeFilenameSlug,
  searchClipboardHistory,
  updateClipboardHistory,
} from '../bridge/friction.mjs'
import { decideTool } from '../bridge/policy.mjs'

test('categorizeFileExtension maps common extensions into clean buckets', () => {
  assert.equal(categorizeFileExtension('.pdf'), 'Documents')
  assert.equal(categorizeFileExtension('DOCX'), 'Documents')
  assert.equal(categorizeFileExtension('.png'), 'Images')
  assert.equal(categorizeFileExtension('.mp4'), 'Videos')
  assert.equal(categorizeFileExtension('.mp3'), 'Audio')
  assert.equal(categorizeFileExtension('.zip'), 'Archives')
  assert.equal(categorizeFileExtension('.exe'), 'Installers')
  assert.equal(categorizeFileExtension('.ts'), 'Code')
  assert.equal(categorizeFileExtension('.xyz'), 'Other')
  assert.equal(categorizeFileExtension(''), 'Other')
})

test('sanitizeFilenameSlug produces Windows-safe slugs', () => {
  assert.equal(sanitizeFilenameSlug('VSCode: TypeScript Error?!'), 'vscode-typescript-error')
  assert.equal(sanitizeFilenameSlug('   ///   ', 'fallback'), 'fallback')
  assert.equal(sanitizeFilenameSlug('hello   world'), 'hello-world')
})

test('isScreenshotFilename detects standard Windows/macOS screenshot names', () => {
  assert.equal(isScreenshotFilename('Screenshot 2026-12-11 034500.png'), true)
  assert.equal(isScreenshotFilename('Capture.PNG'), true)
  assert.equal(isScreenshotFilename('Snip_01.jpg'), true)
  assert.equal(isScreenshotFilename('IMG_2042.png'), true)
  assert.equal(isScreenshotFilename('thermodynamics-notes.pdf'), false)
})

test('updateClipboardHistory deduplicates consecutive entries and caps length', () => {
  let hist = updateClipboardHistory([], 'first snippet', 100, 3)
  hist = updateClipboardHistory(hist, 'first snippet', 200, 3)
  assert.equal(hist.length, 1)
  assert.equal(hist[0].at, 200)

  hist = updateClipboardHistory(hist, 'second snippet', 300, 3)
  hist = updateClipboardHistory(hist, 'third snippet', 400, 3)
  hist = updateClipboardHistory(hist, 'fourth snippet', 500, 3)
  assert.equal(hist.length, 3)
  assert.deepEqual(
    hist.map((h) => h.text),
    ['fourth snippet', 'third snippet', 'second snippet'],
  )
})

test('searchClipboardHistory filters by all query words case-insensitively', () => {
  const hist = [
    { text: 'Meeting notes for physics lab', at: 3 },
    { text: 'npm run build && npm test', at: 2 },
    { text: 'Thermodynamics assignment deadline Friday', at: 1 },
  ]
  assert.equal(searchClipboardHistory(hist, 'physics lab').length, 1)
  assert.equal(searchClipboardHistory(hist, 'THERMO').length, 1)
  assert.equal(searchClipboardHistory(hist, 'nonexistent').length, 0)
  assert.equal(searchClipboardHistory(hist, '', 2).length, 2)
})

test('parseChromeProfiles and matchChromeProfile handle unique and ambiguous names', () => {
  const sample = JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: 'Personal', user_name: 'alice@gmail.com' },
        'Profile 1': { name: 'Work', user_name: 'alice@corp.com' },
        'Profile 2': { name: 'Work', user_name: 'alice@iit.ac.in' },
      },
    },
  })
  const profiles = parseChromeProfiles(sample)
  assert.equal(profiles.length, 3)

  const unique = matchChromeProfile(profiles, 'personal')
  assert.equal(unique.status, 'matched')
  assert.equal(unique.matches[0].dir, 'Default')

  const ambiguous = matchChromeProfile(profiles, 'work')
  assert.equal(ambiguous.status, 'ambiguous')
  assert.equal(ambiguous.matches.length, 2)

  const byEmail = matchChromeProfile(profiles, 'iit.ac.in')
  assert.equal(byEmail.status, 'matched')
  assert.equal(byEmail.matches[0].dir, 'Profile 2')

  const none = matchChromeProfile(profiles, 'gaming')
  assert.equal(none.status, 'none')
})

test('resolveSafeUserFolder allows user subfolders and rejects paths outside home', () => {
  const fakeHome = resolve('C:\\Users\\tester')
  assert.equal(resolveSafeUserFolder('downloads', fakeHome), join(fakeHome, 'Downloads'))
  assert.equal(resolveSafeUserFolder('screenshots', fakeHome), join(fakeHome, 'Pictures', 'Screenshots'))
  assert.throws(() => resolveSafeUserFolder('C:\\Windows\\System32', fakeHome))
  assert.throws(() => resolveSafeUserFolder('..\\..\\Windows', fakeHome))
})

test('policy gates friction read vs write tools and toolkit exposes all tools', () => {
  const toolkit = createFrictionToolkit()
  for (const name of FRICTION_READ_TOOLS) {
    assert.ok(toolkit.byName.has(name), `missing read tool ${name}`)
    assert.equal(decideTool(`mcp__jarvis_friction__${name}`, false), true)
  }
  for (const name of FRICTION_WRITE_TOOLS) {
    assert.ok(toolkit.byName.has(name), `missing write tool ${name}`)
    assert.equal(decideTool(`mcp__jarvis_friction__${name}`, false), false)
    assert.equal(decideTool(`mcp__jarvis_friction__${name}`, true), true)
  }
  assert.ok(DEFAULT_ROUTINES['study mode'])
  assert.ok(DEFAULT_ROUTINES['gaming mode'])
  assert.ok(DEFAULT_ROUTINES['chill mode'])
})
