/**
 * Validation and derivation for worktree names (ported from `Steward/Models/WorktreeName.swift` and
 * `WorktreeNameGenerator.swift`). A worktree's name is used verbatim as both a git branch
 * (`git worktree add -b <name>`) and a leaf folder (`<repo>-worktrees/<name>`), so it must be legal
 * as each. Pure: no I/O, no DOM, no git.
 */

const MAX_NAME_LENGTH = 200
const MAX_SLUG_LENGTH = 40

// Swift's `forbidden` set also carries DEL; here it is checked numerically with the other
// control characters, since a literal 0x7f in source is banned by `controlCharacters.test.ts`.
const FORBIDDEN_CHARS = new Set([' ', '~', '^', ':', '?', '*', '[', '\\', '/'])

/**
 * Whether `name` is legal as both a git branch ref (the subset of `git check-ref-format` that
 * matters for a single-component branch) and a folder name. Deliberately stricter than git in one
 * way — no interior `/` — so the branch and the folder stay in lock-step as one path component.
 *
 * Length is measured in code points, not UTF-16 units, so an emoji counts once rather than twice.
 */
export function isValid(name: string): boolean {
  const codePoints = [...name]
  if (codePoints.length === 0 || codePoints.length > MAX_NAME_LENGTH) return false
  if (name.startsWith('-') || name.startsWith('.') || name.startsWith('/')) return false
  if (name.endsWith('.') || name.endsWith('/') || name.endsWith('.lock')) return false
  if (name === '@') return false
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false
  for (const ch of codePoints) {
    const codePoint = ch.codePointAt(0) as number
    if (codePoint < 0x20 || codePoint === 0x7f) return false
    if (FORBIDDEN_CHARS.has(ch)) return false
  }
  return true
}

/**
 * Lower-case `text`, collapse each run of non-`[a-z0-9]` into a single `-`, cap at
 * `MAX_SLUG_LENGTH`, then trim leading/trailing `-`. The cap is applied while building the slug (not
 * after), so a cut landing on a dash still gets trimmed. May return `""` for all-punctuation input;
 * a non-empty result always satisfies `isValid`.
 */
export function slug(text: string): string {
  let result = ''
  let lastWasDash = false
  for (const ch of text.toLowerCase()) {
    const codePoint = ch.codePointAt(0) as number
    const isAllowed = (codePoint >= 0x61 && codePoint <= 0x7a) || (codePoint >= 0x30 && codePoint <= 0x39)
    if (isAllowed) {
      result += ch
      lastWasDash = false
    } else if (!lastWasDash) {
      result += '-'
      lastWasDash = true
    }
    if (result.length >= MAX_SLUG_LENGTH) break
  }
  while (result.startsWith('-')) result = result.slice(1)
  while (result.endsWith('-')) result = result.slice(0, -1)
  return result
}

/**
 * Whether `slugged` (already lower-cased and slugged) is a generic prompt marker — the bare word
 * `prompt` or `prompt-<digits>` — which names the prompt file, not the change. A slug with real
 * words after "prompt" isn't a marker and is used as-is.
 */
function isGenericPromptMarker(slugged: string): boolean {
  if (slugged === 'prompt') return true
  if (!slugged.startsWith('prompt-')) return false
  const rest = slugged.slice('prompt-'.length)
  return rest.length > 0 && /^[0-9]+$/.test(rest)
}

/**
 * A default worktree name derived from a prompt's `text`: the slug of the first non-blank line that
 * isn't a generic `prompt-N` marker. No `prompt-` prefix — the name reflects the change, not the
 * prompt's origin. Blank text, or text whose only meaningful lines are markers or punctuation, yields
 * `""` (no suggestion).
 */
export function suggestedNameForPromptText(text: string): string {
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.trim() === '') continue
    const slugged = slug(line)
    if (slugged === '' || isGenericPromptMarker(slugged)) continue
    return slugged
  }
  return ''
}

/** The basename minus its last dot-suffix. A leading dot with no other dot has no extension. */
function deletingPathExtension(fileName: string): string {
  const lastDot = fileName.lastIndexOf('.')
  if (lastDot <= 0) return fileName
  return fileName.slice(0, lastDot)
}

/**
 * A default worktree name derived from a prompt file's `fileName`: the basename minus its last
 * dot-suffix, slugged. Yields `""` when the stem slugs to nothing or to a generic `prompt-N` marker
 * (the boilerplate name a prompt file usually carries), so the caller falls back to
 * `suggestedNameForPromptText`.
 */
export function suggestedNameForFileName(fileName: string): string {
  const slugged = slug(deletingPathExtension(fileName))
  return isGenericPromptMarker(slugged) ? '' : slugged
}

/** Pool `generate` draws from — every entry is lowercase ASCII, valid as branch and folder. */
export const NAMES: readonly string[] = [
  'aurora', 'basalt', 'cascade', 'cedar', 'cinder', 'cobalt', 'comet', 'coral',
  'delta', 'drift', 'dune', 'ember', 'fjord', 'flint', 'glacier', 'grove',
  'harbor', 'indigo', 'ivory', 'lagoon', 'lichen', 'marsh', 'meadow', 'mesa',
  'nebula', 'onyx', 'opal', 'pebble', 'quartz', 'quasar', 'reef', 'ridge',
  'saffron', 'slate', 'solar', 'summit', 'thicket', 'tundra', 'vale', 'verdant',
  'willow', 'zephyr',
]

/**
 * A name not present in `used`, drawn at random from `pool`. When every pooled name is taken, falls
 * back to a `<base>-<n>` form (n starting at 2) that isn't in `used`, so the generator always returns
 * some free name rather than colliding.
 *
 * `pool` is injectable so tests can drive a small, known set. `random` is injectable so the
 * exhaustion fallback's own random base pick is deterministic in tests; defaults to `Math.random`.
 */
export function generate(
  used: Set<string>,
  pool: readonly string[] = NAMES,
  random: () => number = Math.random,
): string {
  const available = pool.filter((name) => !used.has(name))
  if (available.length > 0) {
    return available[Math.floor(random() * available.length)] as string
  }

  const base = pool[Math.floor(random() * pool.length)] ?? 'worktree'
  let suffix = 2
  while (used.has(`${base}-${suffix}`)) suffix += 1
  return `${base}-${suffix}`
}
