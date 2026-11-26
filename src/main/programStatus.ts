/**
 * Claude Code's OSC 7501 status reports: `ESC ] 7501 ; state=working:app=claude-code BEL`. Claude
 * sends them only after a terminal answers its `ESC ] 7501 ; ? BEL` query. See
 * `docs/implementation-notes.md`.
 */
export type AgentState = 'working' | 'blocked' | 'done' | 'idle'

export const STATUS_REPLY = '\u001b]7501;?\u0007'

const STATUS_SEQUENCE = /\u001b\]7501;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g
/** An OSC sequence a chunk ended in the middle of. */
const PARTIAL_OSC = /\u001b(?:\]\d*(?:;[^\u0007\u001b]*)?\u001b?)?$/
/** A sequence that has not ended by here is not a status report, and must not grow without limit. */
const MAX_CARRY = 16_384

export interface StatusScan {
  carry: string
  queried: boolean
  /** The last state in the chunk, or `null` when it has none. */
  state: AgentState | null
  /** The text that came with `state`: Claude's question, or a note on what it does. */
  message: string | null
}

/** Claude Code's own limit for `msg=`. */
const MAX_MESSAGE_LENGTH = 2048

/** Terminal output is not trusted: no escape sequence, text-direction override or megabyte of base64 may reach the UI. */
function decodeMessage(encoded: string): string | null {
  const text = Buffer.from(encoded, 'base64').toString('utf8').replace(/[\p{Cc}‪-‮⁦-⁩]+/gu, ' ').trim()
  return text === '' ? null : [...text].slice(0, MAX_MESSAGE_LENGTH).join('')
}

/**
 * The state of Claude's own session, or `null` for anything else. A report with an `id` is about one
 * background task, and says nothing about the session. A session state this does not show (`clear`
 * when Claude quits, `error` when a turn fails, any future one) must still replace the old mark.
 */
function sessionReport(payload: string): Pick<StatusScan, 'state' | 'message'> | null {
  const fields = payload.split(':')
  const state = fields[0]?.startsWith('state=') === true ? fields[0].slice('state='.length) : null
  if (state === null || fields.some((field) => field.startsWith('id='))) return null
  const encoded = fields.find((field) => field.startsWith('msg='))?.slice('msg='.length)
  return {
    state: state === 'working' || state === 'blocked' || state === 'done' ? state : 'idle',
    message: encoded === undefined ? null : decodeMessage(encoded),
  }
}

export function scanProgramStatus(carry: string, data: string): StatusScan {
  const text = carry + data
  let queried = false
  let report: Pick<StatusScan, 'state' | 'message'> = { state: null, message: null }
  for (const [, payload = ''] of text.matchAll(STATUS_SEQUENCE)) {
    if (payload.startsWith('?')) queried = true
    report = sessionReport(payload) ?? report
  }
  const partial = PARTIAL_OSC.exec(text)?.[0] ?? ''
  return { carry: partial.length > MAX_CARRY ? '' : partial, queried, ...report }
}
