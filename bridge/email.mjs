import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { z } from 'zod'

/**
 * Tier 2 — Email (Gmail / Outlook / IMAP & SMTP) for Rika / JARVIS.
 *
 * Pure-Node TLS IMAP + SMTP implementation (zero external dependencies):
 *   - Read unread emails, search by sender/subject/keyword/date/attachment,
 *     read full messages, and generate structured inbox digests.
 *   - Save drafts locally (~/.jarvis/email-drafts/), send/reply via SMTP
 *     (gated by spoken confirmation), and mark read/unread, archive, or trash.
 *   - Supports multiple accounts via ~/.jarvis/email-accounts.json or
 *     JARVIS_EMAIL_USER / JARVIS_EMAIL_PASS in .env.local.
 *
 * Exposes both `emailServer()` (Claude Agent SDK MCP server `jarvis_email`)
 * and `createEmailToolkit()` (Gemini function-calling bridge path).
 */

export const EMAIL_READ_TOOLS = new Set([
  'email_accounts',
  'email_unread',
  'email_search',
  'email_read',
  'email_summarize_inbox',
])

export const EMAIL_WRITE_TOOLS = new Set([
  'email_draft',
  'email_send',
  'email_manage',
])

const DATA_DIR = () => join(homedir(), '.jarvis')
const ACCOUNTS_FILE = () => join(DATA_DIR(), 'email-accounts.json')
const DRAFTS_DIR = () => join(DATA_DIR(), 'email-drafts')

const DEFAULT_TIMEOUT_MS = 15000

const ok = (text) => ({ content: [{ type: 'text', text }] })
const err = (text) => ({ content: [{ type: 'text', text }], isError: true })

// ---------------------------------------------------------------------------
// Provider presets & account loading
// ---------------------------------------------------------------------------

const PROVIDER_PRESETS = {
  'gmail.com': { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
  'googlemail.com': { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
  'outlook.com': { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587 },
  'hotmail.com': { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587 },
  'live.com': { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587 },
  'yahoo.com': { imapHost: 'imap.mail.yahoo.com', imapPort: 993, smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465 },
  'icloud.com': { imapHost: 'imap.mail.me.com', imapPort: 993, smtpHost: 'smtp.mail.me.com', smtpPort: 587 },
  'me.com': { imapHost: 'imap.mail.me.com', imapPort: 993, smtpHost: 'smtp.mail.me.com', smtpPort: 587 },
}

export function inferEmailHosts(emailOrUser) {
  const domain = String(emailOrUser || '').split('@')[1]?.toLowerCase().trim()
  if (domain && PROVIDER_PRESETS[domain]) return PROVIDER_PRESETS[domain]
  if (domain) {
    return {
      imapHost: `imap.${domain}`,
      imapPort: 993,
      smtpHost: `smtp.${domain}`,
      smtpPort: 465,
    }
  }
  return { imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 465 }
}

function normalizeAccount(raw, index = 0) {
  const email = String(raw.email || raw.user || '').trim()
  const user = String(raw.user || raw.email || '').trim()
  const inferred = inferEmailHosts(email || user)
  return {
    name: String(raw.name || (index === 0 ? 'primary' : `account-${index + 1}`)).trim(),
    email: email || user,
    user,
    password: String(raw.password || raw.pass || ''),
    imapHost: String(raw.imapHost || raw.host || inferred.imapHost).trim(),
    imapPort: Number(raw.imapPort || raw.port || inferred.imapPort) || 993,
    smtpHost: String(raw.smtpHost || inferred.smtpHost).trim(),
    smtpPort: Number(raw.smtpPort || inferred.smtpPort) || 465,
    default: Boolean(raw.default),
  }
}

export async function loadEmailAccounts() {
  const accounts = []

  // 1. ~/.jarvis/email-accounts.json
  try {
    const file = ACCOUNTS_FILE()
    if (existsSync(file)) {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.accounts)
          ? parsed.accounts
          : parsed && typeof parsed === 'object'
            ? [parsed]
            : []
      list.forEach((item, i) => {
        if (item && (item.user || item.email)) accounts.push(normalizeAccount(item, i))
      })
    }
  } catch {
    // Ignore malformed file; handled when resolving account
  }

  // 2. Environment variables (.env.local)
  const envUser = process.env.JARVIS_EMAIL_USER?.trim()
  const envPass = process.env.JARVIS_EMAIL_PASS
  if (envUser && envPass) {
    const already = accounts.some((a) => a.user.toLowerCase() === envUser.toLowerCase())
    if (!already) {
      accounts.push(
        normalizeAccount(
          {
            name: process.env.JARVIS_EMAIL_NAME || 'primary',
            email: envUser,
            user: envUser,
            password: envPass,
            imapHost: process.env.JARVIS_EMAIL_HOST,
            imapPort: process.env.JARVIS_EMAIL_PORT,
            smtpHost: process.env.JARVIS_SMTP_HOST,
            smtpPort: process.env.JARVIS_SMTP_PORT,
            default: accounts.length === 0,
          },
          accounts.length,
        ),
      )
    }
  }

  return accounts
}

export async function resolveEmailAccount(accountQuery) {
  const accounts = await loadEmailAccounts()
  if (accounts.length === 0) return { account: null, accounts: [] }

  if (!accountQuery) {
    const def = accounts.find((a) => a.default) || accounts[0]
    return { account: def, accounts }
  }

  const q = String(accountQuery).trim().toLowerCase()
  const exact = accounts.find(
    (a) => a.name.toLowerCase() === q || a.email.toLowerCase() === q,
  )
  if (exact) return { account: exact, accounts }

  const partial = accounts.find(
    (a) => a.name.toLowerCase().includes(q) || a.email.toLowerCase().includes(q),
  )
  return { account: partial || null, accounts }
}

function unconfiguredMessage() {
  return (
    'No email account is configured yet. To connect Gmail or Outlook:\n' +
    '1. Create an App Password in your email provider security settings.\n' +
    '2. Add JARVIS_EMAIL_USER and JARVIS_EMAIL_PASS to .env.local (or save accounts in ~/.jarvis/email-accounts.json).\n' +
    '3. Restart the bridge, or ask me to open your webmail in Chrome in the meantime.'
  )
}

// ---------------------------------------------------------------------------
// MIME, Header & Text Decoding Helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/** Decode RFC 2047 encoded-word sequences (`=?UTF-8?B?...?=` / `=?UTF-8?Q?...?=`). */
export function decodeMimeWords(input) {
  if (!input) return ''
  const str = String(input).replace(/\?=\s+=\?/g, '?==?')
  return str.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, _charset, enc, data) => {
    try {
      if (enc.toUpperCase() === 'B') {
        return Buffer.from(data, 'base64').toString('utf8')
      }
      const qp = data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (__, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
      return Buffer.from(qp, 'latin1').toString('utf8')
    } catch {
      return data
    }
  })
}

export function decodeQuotedPrintable(input) {
  if (!input) return ''
  const cleaned = String(input).replace(/=\r?\n/g, '')
  const bytes = []
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff)
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

export function stripHtmlToText(html) {
  if (!html) return ''
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

export function parseHeaders(rawHeaders) {
  const unfolded = String(rawHeaders || '').replace(/\r?\n[ \t]+/g, ' ')
  const headers = {}
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = decodeMimeWords(line.slice(idx + 1).trim())
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val
  }
  return headers
}

function decodeBodyByTransferEncoding(body, encoding) {
  const enc = String(encoding || '').trim().toLowerCase()
  if (enc === 'base64') {
    try {
      return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
    } catch {
      return body
    }
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(body)
  }
  return body
}

/**
 * Parse a raw RFC 5322 email (headers + body) into `{ headers, text, html, attachments }`.
 */
export function parseRawEmail(raw) {
  const str = String(raw || '')
  const sepIdx = str.search(/\r?\n\r?\n/)
  const rawHead = sepIdx >= 0 ? str.slice(0, sepIdx) : str
  const rawBody = sepIdx >= 0 ? str.slice(sepIdx).replace(/^\r?\n\r?\n/, '') : ''
  const headers = parseHeaders(rawHead)

  const attachments = []
  let textPart = ''
  let htmlPart = ''

  function walkPart(partHeaders, partBody) {
    const ct = (partHeaders['content-type'] || 'text/plain').toLowerCase()
    const cd = (partHeaders['content-disposition'] || '').toLowerCase()
    const cte = partHeaders['content-transfer-encoding'] || ''

    const boundaryMatch = partHeaders['content-type']?.match(/boundary="?([^";\r\n]+)"?/i)
    if (ct.includes('multipart/') && boundaryMatch) {
      const boundary = boundaryMatch[1]
      const chunks = partBody.split(new RegExp(`--${escapeRegExp(boundary)}(?:--)?\\r?\\n?`))
      for (const chunk of chunks.slice(1)) {
        const trimmed = chunk.trim()
        if (!trimmed || trimmed === '--') continue
        const pSep = chunk.search(/\r?\n\r?\n/)
        if (pSep < 0) continue
        const pHead = parseHeaders(chunk.slice(0, pSep))
        const pBody = chunk.slice(pSep).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '')
        walkPart(pHead, pBody)
      }
      return
    }

    const fileMatch =
      partHeaders['content-disposition']?.match(/filename="?([^";\r\n]+)"?/i) ||
      partHeaders['content-type']?.match(/name="?([^";\r\n]+)"?/i)

    if (cd.includes('attachment') || (fileMatch && !ct.startsWith('text/plain') && !ct.startsWith('text/html'))) {
      attachments.push({
        filename: decodeMimeWords(fileMatch?.[1] || 'attachment'),
        contentType: ct.split(';')[0].trim(),
        approxBytes: partBody.length,
      })
      return
    }

    const decoded = decodeBodyByTransferEncoding(partBody, cte)
    if (ct.startsWith('text/plain') && !textPart) {
      textPart = decoded.trim()
    } else if (ct.startsWith('text/html') && !htmlPart) {
      htmlPart = decoded.trim()
    }
  }

  walkPart(headers, rawBody)

  const text = textPart || stripHtmlToText(htmlPart)
  return { headers, text, html: htmlPart, attachments }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function imapQuote(str) {
  return `"${String(str ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function formatImapDate(date) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const d = date instanceof Date ? date : new Date(date)
  return `${String(d.getDate()).padStart(2, '0')}-${months[d.getMonth()]}-${d.getFullYear()}`
}

// ---------------------------------------------------------------------------
// Pure-Node IMAP-over-TLS Client
// ---------------------------------------------------------------------------

export class ImapClient {
  constructor({ host, port = 993, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.host = host
    this.port = port
    this.timeoutMs = timeoutMs
    this.socket = null
    this.buffer = Buffer.alloc(0)
    this.tagSeq = 0
    this.pending = null
  }

  async connect() {
    if (!this.host) throw new Error('IMAP host is not configured.')
    await new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          this.socket?.destroy()
          reject(new Error(`IMAP connection to ${this.host}:${this.port} timed out.`))
        }
      }, this.timeoutMs)

      this.socket = tls.connect(
        { host: this.host, port: this.port, servername: this.host },
        () => {
          // Wait for server greeting line
        },
      )

      this.socket.on('error', (e) => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(e)
        } else if (this.pending) {
          const rej = this.pending.reject
          this.pending = null
          rej(e)
        }
      })

      this.socket.on('close', () => {
        clearTimeout(timer)
        if (this.pending) {
          const rej = this.pending.reject
          this.pending = null
          rej(new Error('IMAP connection closed unexpectedly.'))
        }
      })

      const onGreeting = (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk])
        const idx = this.buffer.indexOf('\r\n')
        if (idx >= 0) {
          const line = this.buffer.slice(0, idx).toString('utf8')
          this.buffer = this.buffer.slice(idx + 2)
          this.socket.off('data', onGreeting)
          this.socket.on('data', (d) => this._onData(d))
          clearTimeout(timer)
          if (!settled) {
            settled = true
            if (line.startsWith('* OK') || line.startsWith('* PREAUTH')) resolve(line)
            else reject(new Error(`Unexpected IMAP greeting: ${line}`))
          }
        }
      }
      this.socket.on('data', onGreeting)
    })
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this._drain()
  }

  _drain() {
    if (!this.pending) return
    const p = this.pending

    while (true) {
      if (p.literalRemaining > 0) {
        if (this.buffer.length < p.literalRemaining) return
        const slice = this.buffer.slice(0, p.literalRemaining)
        this.buffer = this.buffer.slice(p.literalRemaining)
        p.chunks.push(slice.toString('utf8'))
        p.literalRemaining = 0
        continue
      }

      const idx = this.buffer.indexOf('\r\n')
      if (idx < 0) return

      const line = this.buffer.slice(0, idx).toString('utf8')
      this.buffer = this.buffer.slice(idx + 2)
      p.chunks.push(line + '\r\n')

      const litMatch = line.match(/\{(\d+)\}$/)
      if (litMatch) {
        p.literalRemaining = parseInt(litMatch[1], 10)
        continue
      }

      if (line.startsWith(`${p.tag} `)) {
        clearTimeout(p.timer)
        this.pending = null
        const full = p.chunks.join('')
        const status = line.slice(p.tag.length + 1)
        if (status.startsWith('OK')) {
          p.resolve({ status, raw: full, lines: full.split('\r\n') })
        } else {
          p.reject(new Error(`IMAP ${p.cmdName} failed: ${status}`))
        }
        return
      }
    }
  }

  command(cmd, cmdName = cmd.split(' ')[0]) {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('IMAP socket is not connected.'))
    }
    if (this.pending) {
      return Promise.reject(new Error('IMAP client busy with another command.'))
    }
    const tag = `A${String(++this.tagSeq).padStart(4, '0')}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.tag === tag) {
          this.pending = null
          reject(new Error(`IMAP ${cmdName} timed out.`))
        }
      }, this.timeoutMs)
      this.pending = { tag, cmdName, chunks: [], literalRemaining: 0, resolve, reject, timer }
      this.socket.write(`${tag} ${cmd}\r\n`)
      this._drain()
    })
  }

  async login(user, password) {
    return this.command(`LOGIN ${imapQuote(user)} ${imapQuote(password)}`, 'LOGIN')
  }

  async select(folder = 'INBOX') {
    return this.command(`SELECT ${imapQuote(folder)}`, 'SELECT')
  }

  async listFolders() {
    const res = await this.command('LIST "" "*"', 'LIST')
    const folders = []
    for (const line of res.lines) {
      const m = line.match(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (?:"([^"]+)"|([^\r\n]+))/)
      if (m) {
        folders.push({
          flags: m[1],
          name: (m[2] || m[3] || '').trim(),
        })
      }
    }
    return folders
  }

  async uidSearch(criteria) {
    const res = await this.command(`UID SEARCH ${criteria}`, 'UID SEARCH')
    const uids = []
    for (const line of res.lines) {
      if (line.startsWith('* SEARCH')) {
        const parts = line.slice('* SEARCH'.length).trim().split(/\s+/).filter(Boolean)
        for (const p of parts) {
          const n = Number(p)
          if (Number.isInteger(n) && n > 0) uids.push(n)
        }
      }
    }
    return uids
  }

  async uidFetchRaw(uids) {
    if (!uids.length) return []
    const seq = uids.join(',')
    const res = await this.command(`UID FETCH ${seq} (UID FLAGS INTERNALDATE BODY.PEEK[])`, 'UID FETCH')
    return parseImapFetchResponse(res.raw)
  }

  async uidSetFlags(uid, flagOp, flags) {
    return this.command(`UID STORE ${uid} ${flagOp} (${flags})`, 'UID STORE')
  }

  async uidMove(uid, destFolder) {
    await this.command(`UID COPY ${uid} ${imapQuote(destFolder)}`, 'UID COPY')
    await this.uidSetFlags(uid, '+FLAGS.SILENT', '\\Deleted')
    await this.command('EXPUNGE', 'EXPUNGE')
  }

  async close() {
    try {
      if (this.socket && !this.socket.destroyed) {
        await this.command('LOGOUT', 'LOGOUT').catch(() => {})
        this.socket.end()
      }
    } catch {
      this.socket?.destroy()
    }
  }
}

/** Parse `* <seq> FETCH (... BODY[] {len}\r\n<raw>)` blocks from IMAP response text. */
export function parseImapFetchResponse(raw) {
  const messages = []
  let pos = 0
  while (pos < raw.length) {
    const start = raw.indexOf('* ', pos)
    if (start < 0) break
    const fetchIdx = raw.indexOf(' FETCH (', start)
    if (fetchIdx < 0) break

    const lineEnd = raw.indexOf('\r\n', fetchIdx)
    if (lineEnd < 0) break
    const metaLine = raw.slice(start, lineEnd)

    const uidMatch = metaLine.match(/\bUID (\d+)/i)
    const flagsMatch = metaLine.match(/\bFLAGS \(([^)]*)\)/i)
    const dateMatch = metaLine.match(/\bINTERNALDATE "([^"]+)"/i)
    const litMatch = metaLine.match(/\{(\d+)\}$/)

    if (!litMatch) {
      pos = lineEnd + 2
      continue
    }

    const bodyLen = parseInt(litMatch[1], 10)
    // Slice by byte length using Buffer
    const afterLine = raw.slice(lineEnd + 2)
    const afterBuf = Buffer.from(afterLine, 'utf8')
    const bodyRaw = afterBuf.slice(0, bodyLen).toString('utf8')
    const parsed = parseRawEmail(bodyRaw)

    messages.push({
      uid: uidMatch ? Number(uidMatch[1]) : null,
      flags: flagsMatch ? flagsMatch[1].split(/\s+/).filter(Boolean) : [],
      unread: !(flagsMatch?.[1] || '').includes('\\Seen'),
      internalDate: dateMatch?.[1] || parsed.headers.date || '',
      from: parsed.headers.from || '(unknown sender)',
      to: parsed.headers.to || '',
      cc: parsed.headers.cc || '',
      subject: parsed.headers.subject || '(no subject)',
      date: parsed.headers.date || dateMatch?.[1] || '',
      messageId: parsed.headers['message-id'] || '',
      text: parsed.text,
      attachments: parsed.attachments,
    })

    // Advance past this FETCH block
    const consumedChars = bodyRaw.length
    pos = lineEnd + 2 + consumedChars
  }
  return messages
}

// ---------------------------------------------------------------------------
// Pure-Node SMTP Client (TLS 465 or STARTTLS 587)
// ---------------------------------------------------------------------------

function readSmtpReply(socket, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('SMTP response timed out.'))
    }, timeoutMs)

    function cleanup() {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onErr)
    }
    function onErr(e) {
      cleanup()
      reject(e)
    }
    function onData(chunk) {
      buf += chunk.toString('utf8')
      const lines = buf.split(/\r?\n/)
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i]
        if (/^\d{3} /.test(line)) {
          cleanup()
          resolve({ code: parseInt(line.slice(0, 3), 10), text: buf.trim() })
          return
        }
      }
    }
    socket.on('data', onData)
    socket.on('error', onErr)
  })
}

async function smtpCommand(socket, cmd, expectedCodes) {
  const replyPromise = readSmtpReply(socket)
  socket.write(cmd + '\r\n')
  const reply = await replyPromise
  if (!expectedCodes.includes(reply.code)) {
    throw new Error(`SMTP error (${reply.code}): ${reply.text}`)
  }
  return reply
}

export async function sendSmtpMail({ account, to, cc, subject, body, inReplyTo }) {
  const host = account.smtpHost
  const port = account.smtpPort || 465
  if (!host) throw new Error('SMTP host is not configured.')

  let socket
  if (port === 465) {
    socket = tls.connect({ host, port, servername: host })
    await readSmtpReply(socket)
  } else {
    const plain = createConnection({ host, port })
    await readSmtpReply(plain)
    await smtpCommand(plain, 'EHLO jarvis.local', [250])
    await smtpCommand(plain, 'STARTTLS', [220])
    socket = tls.connect({ socket: plain, servername: host })
  }

  try {
    await smtpCommand(socket, 'EHLO jarvis.local', [250])
    await smtpCommand(socket, 'AUTH LOGIN', [334])
    await smtpCommand(socket, Buffer.from(account.user, 'utf8').toString('base64'), [334])
    await smtpCommand(socket, Buffer.from(account.password, 'utf8').toString('base64'), [235])

    await smtpCommand(socket, `MAIL FROM:<${account.email}>`, [250])
    const recipients = [
      ...String(to).split(',').map((s) => s.trim()).filter(Boolean),
      ...(cc ? String(cc).split(',').map((s) => s.trim()).filter(Boolean) : []),
    ]
    for (const rcpt of recipients) {
      const addr = rcpt.match(/<([^>]+)>/)?.[1] || rcpt
      await smtpCommand(socket, `RCPT TO:<${addr}>`, [250, 251])
    }

    await smtpCommand(socket, 'DATA', [354])
    const msgId = `<${randomUUID()}@rika.local>`
    const headers = [
      `From: ${account.email}`,
      `To: ${to}`,
      ...(cc ? [`Cc: ${cc}`] : []),
      `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ]
    const b64Body = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
    const rawMsg = `${headers.join('\r\n')}\r\n\r\n${b64Body}\r\n.`
    await smtpCommand(socket, rawMsg, [250])
    await smtpCommand(socket, 'QUIT', [221]).catch(() => {})
    return { messageId: msgId }
  } finally {
    socket.destroy()
  }
}

// ---------------------------------------------------------------------------
// High-level IMAP Session Helper
// ---------------------------------------------------------------------------

async function withImap(accountQuery, folder, fn) {
  const { account, accounts } = await resolveEmailAccount(accountQuery)
  if (!account) {
    if (accounts.length === 0) throw new Error(unconfiguredMessage())
    throw new Error(
      `No email account matched "${accountQuery}". Available: ${accounts.map((a) => `${a.name} (${a.email})`).join(', ')}`,
    )
  }

  const client = new ImapClient({ host: account.imapHost, port: account.imapPort })
  await client.connect()
  try {
    await client.login(account.user, account.password)
    if (folder !== null) await client.select(folder || 'INBOX')
    return await fn(client, account)
  } finally {
    await client.close()
  }
}

function formatMessageSummary(msg, bodyLimit = 350) {
  const preview = (msg.text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, bodyLimit)
  const attText = msg.attachments.length
    ? ` | Attachments: ${msg.attachments.map((a) => a.filename).join(', ')}`
    : ''
  const flagTag = msg.unread ? '[UNREAD]' : '[READ]'
  return (
    `UID ${msg.uid} ${flagTag} | From: ${msg.from} | Subject: ${msg.subject} | Date: ${msg.date}${attText}\n` +
    `  Preview: ${preview || '(empty body)'}`
  )
}

async function resolveSpecialFolder(client, kind) {
  const folders = await client.listFolders()
  const patterns =
    kind === 'trash'
      ? [/\\Trash/i, /^\[Gmail\]\/Trash$/i, /^Trash$/i, /^Deleted Items$/i, /^Deleted$/i]
      : [/\\Archive/i, /\\All/i, /^\[Gmail\]\/All Mail$/i, /^Archive$/i]

  for (const pat of patterns) {
    const found = folders.find((f) => pat.test(f.flags) || pat.test(f.name))
    if (found) return found.name
  }
  return kind === 'trash' ? 'Trash' : 'Archive'
}

// ---------------------------------------------------------------------------
// Toolkit (shared by Gemini declarations + Claude Agent SDK MCP server)
// ---------------------------------------------------------------------------

export function createEmailToolkit() {
  const specs = [
    {
      name: 'email_accounts',
      requiresConfirmation: false,
      description:
        'List configured email accounts (name, email address, IMAP/SMTP host) or explain how to connect one if none are configured.',
      zodSchema: {},
      jsonSchema: { type: 'OBJECT', properties: {} },
      async execute() {
        const accounts = await loadEmailAccounts()
        if (accounts.length === 0) return ok(unconfiguredMessage())
        const lines = accounts.map(
          (a) =>
            `- ${a.name}${a.default ? ' (default)' : ''}: ${a.email} (${a.imapHost}:${a.imapPort})`,
        )
        return ok(`Configured email accounts:\n${lines.join('\n')}`)
      },
    },

    {
      name: 'email_unread',
      requiresConfirmation: false,
      description:
        'Fetch unread emails from INBOX. Returns sender, subject, date, UID, attachment names, and a clean text preview for each unread mail.',
      zodSchema: {
        limit: z.number().int().min(1).max(25).optional().describe('Max unread emails to return (default 10).'),
        folder: z.string().optional().describe('IMAP folder (default INBOX).'),
        account: z.string().optional().describe('Account name or email if multiple are configured.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          limit: { type: 'INTEGER', description: 'Max unread emails to return (default 10).' },
          folder: { type: 'STRING', description: 'IMAP folder (default INBOX).' },
          account: { type: 'STRING', description: 'Account name or email if multiple are configured.' },
        },
      },
      async execute(args) {
        const limit = Math.min(25, Math.max(1, Number(args?.limit) || 10))
        try {
          return await withImap(args?.account, args?.folder || 'INBOX', async (client, account) => {
            const uids = await client.uidSearch('UNSEEN')
            if (uids.length === 0) {
              return ok(`No unread emails in ${account.email} (${args?.folder || 'INBOX'}).`)
            }
            const recentUids = uids.slice(-limit).reverse()
            const msgs = await client.uidFetchRaw(recentUids)
            msgs.sort((a, b) => (b.uid || 0) - (a.uid || 0))
            return ok(
              `${uids.length} unread email(s) in ${account.email} (showing latest ${msgs.length}):\n\n` +
                msgs.map((m) => formatMessageSummary(m, 350)).join('\n\n'),
            )
          })
        } catch (e) {
          return err(e.message)
        }
      },
    },

    {
      name: 'email_search',
      requiresConfirmation: false,
      description:
        'Find emails matching a keyword, sender, subject, recent days, unread status, or attachments.',
      zodSchema: {
        query: z.string().optional().describe('General search text (matches subject, sender, or body).'),
        from: z.string().optional().describe('Filter by sender name or email address.'),
        subject: z.string().optional().describe('Filter by subject text.'),
        sinceDays: z.number().int().min(1).max(365).optional().describe('Only emails from the last N days.'),
        unreadOnly: z.boolean().optional().describe('If true, only return unread emails.'),
        hasAttachment: z.boolean().optional().describe('If true, filter results to emails with attachments.'),
        folder: z.string().optional().describe('IMAP folder (default INBOX).'),
        limit: z.number().int().min(1).max(25).optional().describe('Max results to return (default 10).'),
        account: z.string().optional().describe('Account name or email.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING', description: 'General search text (subject, sender, body).' },
          from: { type: 'STRING', description: 'Filter by sender.' },
          subject: { type: 'STRING', description: 'Filter by subject.' },
          sinceDays: { type: 'INTEGER', description: 'Only emails from the last N days.' },
          unreadOnly: { type: 'BOOLEAN', description: 'Only unread emails.' },
          hasAttachment: { type: 'BOOLEAN', description: 'Only emails with attachments.' },
          folder: { type: 'STRING', description: 'IMAP folder (default INBOX).' },
          limit: { type: 'INTEGER', description: 'Max results (default 10).' },
          account: { type: 'STRING', description: 'Account name or email.' },
        },
      },
      async execute(args) {
        const limit = Math.min(25, Math.max(1, Number(args?.limit) || 10))
        const terms = []
        if (args?.unreadOnly) terms.push('UNSEEN')
        if (args?.from) terms.push(`FROM ${imapQuote(args.from)}`)
        if (args?.subject) terms.push(`SUBJECT ${imapQuote(args.subject)}`)
        if (args?.query) terms.push(`TEXT ${imapQuote(args.query)}`)
        if (args?.sinceDays) {
          const since = new Date(Date.now() - Number(args.sinceDays) * 86400_000)
          terms.push(`SINCE ${formatImapDate(since)}`)
        }
        const criteria = terms.length ? terms.join(' ') : 'ALL'

        try {
          return await withImap(args?.account, args?.folder || 'INBOX', async (client, account) => {
            const uids = await client.uidSearch(criteria)
            if (uids.length === 0) {
              return ok(`No emails matched (${criteria}) in ${account.email}.`)
            }
            const fetchCount = args?.hasAttachment ? Math.min(40, limit * 3) : limit
            const slice = uids.slice(-fetchCount).reverse()
            let msgs = await client.uidFetchRaw(slice)
            if (args?.hasAttachment) {
              msgs = msgs.filter((m) => m.attachments.length > 0).slice(0, limit)
            }
            msgs.sort((a, b) => (b.uid || 0) - (a.uid || 0))
            if (msgs.length === 0) {
              return ok(`No matching emails with attachments found in ${account.email}.`)
            }
            return ok(
              `Found ${uids.length} matching email(s) in ${account.email} (showing ${msgs.length}):\n\n` +
                msgs.map((m) => formatMessageSummary(m, 350)).join('\n\n'),
            )
          })
        } catch (e) {
          return err(e.message)
        }
      },
    },

    {
      name: 'email_read',
      requiresConfirmation: false,
      description:
        'Read the full text, headers, and attachment list of a specific email by its UID.',
      zodSchema: {
        uid: z.number().int().positive().describe('IMAP UID of the email to read.'),
        folder: z.string().optional().describe('IMAP folder (default INBOX).'),
        account: z.string().optional().describe('Account name or email.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          uid: { type: 'INTEGER', description: 'IMAP UID of the email.' },
          folder: { type: 'STRING', description: 'IMAP folder (default INBOX).' },
          account: { type: 'STRING', description: 'Account name or email.' },
        },
        required: ['uid'],
      },
      async execute(args) {
        const uid = Number(args?.uid)
        if (!Number.isInteger(uid) || uid <= 0) return err('A valid positive integer `uid` is required.')
        try {
          return await withImap(args?.account, args?.folder || 'INBOX', async (client) => {
            const msgs = await client.uidFetchRaw([uid])
            if (msgs.length === 0) return err(`Email UID ${uid} was not found.`)
            const m = msgs[0]
            const att = m.attachments.length
              ? `\nAttachments: ${m.attachments.map((a) => `${a.filename} (${a.contentType})`).join(', ')}`
              : ''
            const body = m.text.length > 6000 ? `${m.text.slice(0, 6000)}\n...(truncated)` : m.text
            return ok(
              `UID: ${m.uid} (${m.unread ? 'UNREAD' : 'READ'})\n` +
                `From: ${m.from}\nTo: ${m.to}\n` +
                (m.cc ? `Cc: ${m.cc}\n` : '') +
                `Subject: ${m.subject}\nDate: ${m.date}` +
                (m.messageId ? `\nMessage-ID: ${m.messageId}` : '') +
                `${att}\n\n${body || '(empty body)'}`,
            )
          })
        } catch (e) {
          return err(e.message)
        }
      },
    },

    {
      name: 'email_summarize_inbox',
      requiresConfirmation: false,
      description:
        'Fetch a clean digest of recent or unread emails so you can summarize the inbox, highlight urgent items, deadlines, deliveries, or action items.',
      zodSchema: {
        sinceDays: z.number().int().min(1).max(30).optional().describe('Look back N days (default 3).'),
        unreadOnly: z.boolean().optional().describe('Only include unread emails (default false).'),
        limit: z.number().int().min(1).max(25).optional().describe('Max emails to include (default 15).'),
        account: z.string().optional().describe('Account name or email.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          sinceDays: { type: 'INTEGER', description: 'Look back N days (default 3).' },
          unreadOnly: { type: 'BOOLEAN', description: 'Only include unread emails (default false).' },
          limit: { type: 'INTEGER', description: 'Max emails to include (default 15).' },
          account: { type: 'STRING', description: 'Account name or email.' },
        },
      },
      async execute(args) {
        const sinceDays = Math.min(30, Math.max(1, Number(args?.sinceDays) || 3))
        const limit = Math.min(25, Math.max(1, Number(args?.limit) || 15))
        const since = new Date(Date.now() - sinceDays * 86400_000)
        const criteria = `${args?.unreadOnly ? 'UNSEEN ' : ''}SINCE ${formatImapDate(since)}`

        try {
          return await withImap(args?.account, 'INBOX', async (client, account) => {
            let uids = await client.uidSearch(criteria)
            if (uids.length === 0 && !args?.unreadOnly) {
              uids = await client.uidSearch('ALL')
            }
            if (uids.length === 0) {
              return ok(`Inbox is empty for ${account.email}.`)
            }
            const slice = uids.slice(-limit).reverse()
            const msgs = await client.uidFetchRaw(slice)
            msgs.sort((a, b) => (b.uid || 0) - (a.uid || 0))
            const unreadCount = msgs.filter((m) => m.unread).length
            return ok(
              `Inbox digest for ${account.email} (${msgs.length} emails, ${unreadCount} unread):\n\n` +
                msgs.map((m) => formatMessageSummary(m, 450)).join('\n\n'),
            )
          })
        } catch (e) {
          return err(e.message)
        }
      },
    },

    {
      name: 'email_draft',
      requiresConfirmation: false,
      description:
        'Save an email draft locally to ~/.jarvis/email-drafts/ without sending it. Useful for preparing a reply for review.',
      zodSchema: {
        to: z.string().min(1).describe('Recipient email address(es).'),
        subject: z.string().min(1).describe('Email subject.'),
        body: z.string().min(1).describe('Email body text.'),
        cc: z.string().optional().describe('Optional CC recipients.'),
        inReplyTo: z.string().optional().describe('Optional Message-ID being replied to.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          to: { type: 'STRING', description: 'Recipient email address(es).' },
          subject: { type: 'STRING', description: 'Email subject.' },
          body: { type: 'STRING', description: 'Email body text.' },
          cc: { type: 'STRING', description: 'Optional CC recipients.' },
          inReplyTo: { type: 'STRING', description: 'Optional Message-ID being replied to.' },
        },
        required: ['to', 'subject', 'body'],
      },
      async execute(args) {
        try {
          await mkdir(DRAFTS_DIR(), { recursive: true })
          const slug = String(args.subject || 'draft')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40)
          const filename = `${Date.now()}-${slug || 'draft'}.md`
          const fullPath = join(DRAFTS_DIR(), filename)
          const content =
            `To: ${args.to}\n` +
            (args.cc ? `Cc: ${args.cc}\n` : '') +
            `Subject: ${args.subject}\n` +
            (args.inReplyTo ? `In-Reply-To: ${args.inReplyTo}\n` : '') +
            `\n${args.body}\n`
          await writeFile(fullPath, content, 'utf8')
          return ok(`Saved email draft to ${fullPath}.`)
        } catch (e) {
          return err(`Could not save draft: ${e.message}`)
        }
      },
    },

    {
      name: 'email_send',
      requiresConfirmation: true,
      description:
        'Send an email or reply via SMTP. Always gated behind explicit spoken confirmation from the user.',
      zodSchema: {
        to: z.string().min(1).describe('Recipient email address(es).'),
        subject: z.string().min(1).describe('Email subject.'),
        body: z.string().min(1).describe('Plain-text email body.'),
        cc: z.string().optional().describe('Optional CC recipients.'),
        inReplyTo: z.string().optional().describe('Optional Message-ID being replied to.'),
        account: z.string().optional().describe('Account name or email to send from.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          to: { type: 'STRING', description: 'Recipient email address(es).' },
          subject: { type: 'STRING', description: 'Email subject.' },
          body: { type: 'STRING', description: 'Plain-text email body.' },
          cc: { type: 'STRING', description: 'Optional CC recipients.' },
          inReplyTo: { type: 'STRING', description: 'Optional Message-ID being replied to.' },
          account: { type: 'STRING', description: 'Account name or email to send from.' },
        },
        required: ['to', 'subject', 'body'],
      },
      async execute(args) {
        const { account, accounts } = await resolveEmailAccount(args?.account)
        if (!account) {
          return err(
            accounts.length === 0
              ? unconfiguredMessage()
              : `No email account matched "${args?.account}".`,
          )
        }
        try {
          const res = await sendSmtpMail({
            account,
            to: args.to,
            cc: args.cc,
            subject: args.subject,
            body: args.body,
            inReplyTo: args.inReplyTo,
          })
          return ok(`Sent email from ${account.email} to ${args.to} (${res.messageId}).`)
        } catch (e) {
          return err(`Failed to send email: ${e.message}`)
        }
      },
    },

    {
      name: 'email_manage',
      requiresConfirmation: (args) => args?.action === 'archive' || args?.action === 'trash',
      description:
        'Manage an email by UID: mark_read, mark_unread, archive, or trash. Archiving and trashing require user confirmation.',
      zodSchema: {
        action: z.enum(['mark_read', 'mark_unread', 'archive', 'trash']).describe('Action to perform.'),
        uid: z.number().int().positive().describe('IMAP UID of the email.'),
        folder: z.string().optional().describe('Source IMAP folder (default INBOX).'),
        account: z.string().optional().describe('Account name or email.'),
      },
      jsonSchema: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['mark_read', 'mark_unread', 'archive', 'trash'],
            description: 'Action to perform.',
          },
          uid: { type: 'INTEGER', description: 'IMAP UID of the email.' },
          folder: { type: 'STRING', description: 'Source IMAP folder (default INBOX).' },
          account: { type: 'STRING', description: 'Account name or email.' },
        },
        required: ['action', 'uid'],
      },
      async execute(args) {
        const uid = Number(args?.uid)
        const action = args?.action
        if (!Number.isInteger(uid) || uid <= 0) return err('A valid positive integer `uid` is required.')
        try {
          return await withImap(args?.account, args?.folder || 'INBOX', async (client) => {
            if (action === 'mark_read') {
              await client.uidSetFlags(uid, '+FLAGS.SILENT', '\\Seen')
              return ok(`Marked email UID ${uid} as read.`)
            }
            if (action === 'mark_unread') {
              await client.uidSetFlags(uid, '-FLAGS.SILENT', '\\Seen')
              return ok(`Marked email UID ${uid} as unread.`)
            }
            if (action === 'archive' || action === 'trash') {
              const dest = await resolveSpecialFolder(client, action)
              await client.uidMove(uid, dest)
              return ok(`Moved email UID ${uid} to ${dest}.`)
            }
            return err(`Unsupported action: ${action}`)
          })
        } catch (e) {
          return err(e.message)
        }
      },
    },
  ]

  const byName = new Map(specs.map((s) => [s.name, s]))

  return {
    specs,
    byName,
    geminiDeclarations() {
      return specs.map((s) => ({
        name: s.name,
        description: s.description,
        parameters: s.jsonSchema,
      }))
    },
  }
}

/** Claude Agent SDK in-process MCP server (`mcp__jarvis_email__*`). */
export function emailServer() {
  const toolkit = createEmailToolkit()
  return createSdkMcpServer({
    name: 'jarvis_email',
    version: '1.0.0',
    tools: toolkit.specs.map((s) =>
      tool(s.name, s.description, s.zodSchema, async (args) => s.execute(args)),
    ),
  })
}
