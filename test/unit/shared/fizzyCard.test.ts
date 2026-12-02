import { describe, expect, it } from 'vitest'
import { decodeFizzyCardsResult, fizzyCardListCommand, openCards, type FizzyCard, type FizzyCliOutcome } from '../../../src/shared/fizzyCard.ts'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'

/** Port of `FizzyCardsParserTests` and the command-building half of `FizzyCardsReaderTests`. */

function outcome(overrides: Partial<FizzyCliOutcome> = {}): FizzyCliOutcome {
  return { status: 0, stdout: '', stderr: '', timedOut: false, ...overrides }
}

const TIMEOUT_MS = 30_000

const GOOD_CARD = { number: 37, title: 'Fix the thing', closed: false, url: 'https://app.fizzy.do/1/cards/37' }
const CLOSED_CARD = { number: 4, title: 'Old', closed: true, url: 'https://app.fizzy.do/1/cards/4' }

function envelope(data: unknown): string {
  return JSON.stringify({ success: true, data })
}

describe('fizzyCardListCommand', () => {
  it('is the exact command line', () => {
    expect(fizzyCardListCommand('03g8w4j236qfpaqrgv1esriwt')).toBe("fizzy card list --board '03g8w4j236qfpaqrgv1esriwt'")
  })

  it('passes the board id through singleQuoted', () => {
    expect(fizzyCardListCommand("a'b")).toBe(`fizzy card list --board ${singleQuoted("a'b")}`)
  })

  it('is a prefix replacement, not an append, for an overridden fizzy token', () => {
    const command = fizzyCardListCommand('b1', 'wrapper')
    expect(command.startsWith('wrapper card list')).toBe(true)
    expect(command).not.toContain('fizzy card list --board')
  })
})

describe('decodeFizzyCardsResult', () => {
  it('decodes an ordered 2-card success envelope, fields intact', () => {
    const stdout = envelope([GOOD_CARD, CLOSED_CARD])
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [GOOD_CARD, CLOSED_CARD] })
  })

  it('decodes an empty board as a genuine empty list, not an error', () => {
    const stdout = envelope([])
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [] })
  })

  it('treats an absent data key on a success envelope as an empty list', () => {
    const stdout = JSON.stringify({ success: true })
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [] })
  })

  it('reports an API error with Fizzy\'s own message, verbatim, at exit 0', () => {
    const stdout = JSON.stringify({ success: false, error: { message: 'board not found' } })
    expect(decodeFizzyCardsResult(outcome({ status: 0, stdout }), TIMEOUT_MS)).toEqual({ status: 'apiError', message: 'board not found' })
  })

  it.each([
    ['success:false has no error key', { success: false }],
    ['the error shape is malformed', { success: false, error: 'boom' }],
  ])('yields apiError with the generic fallback, not malformed output, when %s', (_name, body) => {
    const stdout = JSON.stringify(body)
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'apiError', message: 'Fizzy returned an error.' })
  })

  it('a malformed error key on a success:true envelope is ignored and the cards still decode', () => {
    const stdout = JSON.stringify({ success: true, data: [GOOD_CARD], error: 'heads up' })
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [GOOD_CARD] })
  })

  // The valid card array beside `success: 'true'` is the fixture only a real boolean-type check rejects.
  it.each([
    ['non-JSON stdout', 'not json'],
    ['an object with no success key at all, not an apiError', JSON.stringify({ foo: 1 })],
    ['data that is not an array at all', JSON.stringify({ success: true, data: { not: 'an array' } })],
    ['a non-boolean success ("true" as a string) with an otherwise-valid card array', JSON.stringify({ success: 'true', data: [GOOD_CARD] })],
  ])('reports malformed output for %s', (_name, stdout) => {
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the cards fizzy returned.",
    })
  })

  it('uses stderr\'s first non-blank line when stdout is undecodable and stderr has one', () => {
    const result = outcome({ stdout: 'not json', stderr: '  auth required\nmore noise\n' })
    expect(decodeFizzyCardsResult(result, TIMEOUT_MS)).toEqual({ status: 'unavailable', message: 'auth required' })
  })

  // Both come before any parse, so a good envelope in stdout must not mask them.
  it("reports fizzy's own launch-failure and timeout messages, whatever stdout holds", () => {
    const stdout = envelope([GOOD_CARD])
    expect(decodeFizzyCardsResult(outcome({ status: null, stdout }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't run fizzy. Is the Fizzy CLI installed?",
    })
    expect(decodeFizzyCardsResult(outcome({ status: null, timedOut: true, stdout }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "fizzy didn't respond within 30 seconds.",
    })
    expect(decodeFizzyCardsResult(outcome({ status: null, timedOut: true }), 5_000)).toEqual({
      status: 'unavailable',
      message: "fizzy didn't respond within 5 seconds.",
    })
  })

  it('a non-zero exit code with a good success:true envelope still decodes the cards', () => {
    const stdout = envelope([GOOD_CARD])
    expect(decodeFizzyCardsResult(outcome({ status: 1, stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [GOOD_CARD] })
  })

  it('decodes through rc-file chatter preceding the envelope (two-step lenient parse)', () => {
    const stdout = `Last login: Mon Sep 15 10:00:00 on ttys000\n${envelope([GOOD_CARD])}`
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [GOOD_CARD] })
  })

  it("success:false never reads data — Fizzy's own message wins even when data alongside it is malformed", () => {
    const stdout = JSON.stringify({ success: false, error: { message: 'nope' }, data: { not: 'an array' } })
    expect(decodeFizzyCardsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'apiError', message: 'nope' })
  })
})

describe('decodeFizzyCard', () => {
  // Each bad card breaks exactly one field of an otherwise-valid card, so it survives if, and only
  // if, that field's guard is gone.
  const badCards: ReadonlyArray<Record<string, unknown>> = [
    { ...GOOD_CARD, number: 'thirty-seven' },
    { ...GOOD_CARD, title: 42 },
    { ...GOOD_CARD, closed: 'yes' },
    { ...GOOD_CARD, url: undefined },
    { ...GOOD_CARD, url: '' },
  ]

  it('drops each bad card and keeps the good one, but reports malformed output when every card is bad', () => {
    expect(decodeFizzyCardsResult(outcome({ stdout: envelope([GOOD_CARD, ...badCards]) }), TIMEOUT_MS)).toEqual({ status: 'ok', cards: [GOOD_CARD] })
    expect(decodeFizzyCardsResult(outcome({ stdout: envelope(badCards) }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the cards fizzy returned.",
    })
  })
})

describe('openCards', () => {
  it('drops closed cards, keeping open ones (parser stays faithful, this is the backstop)', () => {
    expect(openCards([GOOD_CARD as FizzyCard, CLOSED_CARD as FizzyCard])).toEqual([GOOD_CARD])
  })
})
