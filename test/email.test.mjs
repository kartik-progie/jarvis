import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEmailToolkit,
  decodeMimeWords,
  decodeQuotedPrintable,
  EMAIL_READ_TOOLS,
  EMAIL_WRITE_TOOLS,
  formatImapDate,
  inferEmailHosts,
  parseImapFetchResponse,
  parseRawEmail,
  stripHtmlToText,
} from '../bridge/email.mjs'
import { decideTool } from '../bridge/policy.mjs'

test('inferEmailHosts resolves Gmail, Outlook, and custom domains', () => {
  assert.deepEqual(inferEmailHosts('alice@gmail.com'), {
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
  })
  assert.deepEqual(inferEmailHosts('bob@outlook.com'), {
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
  })
  assert.deepEqual(inferEmailHosts('student@iitb.ac.in'), {
    imapHost: 'imap.iitb.ac.in',
    imapPort: 993,
    smtpHost: 'smtp.iitb.ac.in',
    smtpPort: 465,
  })
})

test('decodeMimeWords decodes Base64 and Quoted-Printable RFC 2047 headers', () => {
  const b64 = '=?UTF-8?B?SGVsbG8gUmlrYSE=?='
  assert.equal(decodeMimeWords(b64), 'Hello Rika!')

  const qp = '=?UTF-8?Q?Meeting_at_4=3A30_PM?='
  assert.equal(decodeMimeWords(qp), 'Meeting at 4:30 PM')
})

test('decodeQuotedPrintable handles soft line breaks and hex escapes', () => {
  const input = 'Line one =\r\ncontinued=21'
  assert.equal(decodeQuotedPrintable(input), 'Line one continued!')
})

test('stripHtmlToText removes scripts, styles, and tags cleanly', () => {
  const html =
    '<style>.a{color:red}</style><script>alert(1)</script>' +
    '<p>Hello &amp; welcome<br/>Second line</p>'
  assert.equal(stripHtmlToText(html), 'Hello & welcome\nSecond line')
})

test('parseRawEmail extracts multipart text, attachments, and decoded headers', () => {
  const raw = [
    'From: "Prof. Sharma" <sharma@example.edu>',
    'To: student@example.edu',
    'Subject: =?UTF-8?B?QXNzaWdubWVudCAz?=',
    'Date: Fri, 11 Dec 2026 09:00:00 +0530',
    'Content-Type: multipart/mixed; boundary="BOUND"',
    '',
    '--BOUND',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Please submit by Friday=2E',
    '--BOUND',
    'Content-Type: application/pdf; name="syllabus.pdf"',
    'Content-Disposition: attachment; filename="syllabus.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQK',
    '--BOUND--',
  ].join('\r\n')

  const parsed = parseRawEmail(raw)
  assert.equal(parsed.headers.subject, 'Assignment 3')
  assert.equal(parsed.text, 'Please submit by Friday.')
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].filename, 'syllabus.pdf')
})

test('parseImapFetchResponse parses UID, unread status, and literal body', () => {
  const body = 'From: alerts@bank.test\r\nSubject: OTP\r\n\r\nYour code is 123456.'
  const byteLen = Buffer.byteLength(body, 'utf8')
  const raw = `* 1 FETCH (UID 42 FLAGS () INTERNALDATE "11-Dec-2026 04:00:00 +0530" BODY[] {${byteLen}}\r\n${body})\r\nA0001 OK FETCH completed\r\n`

  const msgs = parseImapFetchResponse(raw)
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].uid, 42)
  assert.equal(msgs[0].unread, true)
  assert.equal(msgs[0].subject, 'OTP')
  assert.equal(msgs[0].text, 'Your code is 123456.')
})

test('formatImapDate formats IMAP search dates', () => {
  assert.equal(formatImapDate(new Date('2026-12-11T10:00:00Z')), '11-Dec-2026')
})

test('policy gates email read vs write tools and toolkit exposes all tools', () => {
  for (const name of EMAIL_READ_TOOLS) {
    assert.equal(decideTool(`mcp__jarvis_email__${name}`, false), true, `${name} should be allowed in read-only`)
  }
  for (const name of EMAIL_WRITE_TOOLS) {
    assert.equal(decideTool(`mcp__jarvis_email__${name}`, false), false, `${name} should be blocked in read-only`)
    assert.equal(decideTool(`mcp__jarvis_email__${name}`, true), true, `${name} should be allowed with writes`)
  }

  const toolkit = createEmailToolkit()
  const decls = toolkit.geminiDeclarations()
  assert.equal(decls.length, EMAIL_READ_TOOLS.size + EMAIL_WRITE_TOOLS.size)

  assert.equal(toolkit.byName.get('email_send').requiresConfirmation, true)
  const manage = toolkit.byName.get('email_manage')
  assert.equal(manage.requiresConfirmation({ action: 'mark_read' }), false)
  assert.equal(manage.requiresConfirmation({ action: 'archive' }), true)
  assert.equal(manage.requiresConfirmation({ action: 'trash' }), true)
})
