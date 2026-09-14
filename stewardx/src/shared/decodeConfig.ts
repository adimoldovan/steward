/**
 * Strips `//` and block comments, string-aware so a marker inside a string literal (or an
 * escaped quote) survives. Ruling P6: this is deliberately not a full JSON5 parser — single-
 * quoted strings and unquoted keys are left alone, which makes them invalid JSON downstream.
 */
function stripComments(text: string): string {
  let out = ''
  let inString = false
  let i = 0
  while (i < text.length) {
    const ch = text.charAt(i)
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += text.charAt(i + 1)
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && text.charAt(i + 1) === '/') {
      i += 2
      while (i < text.length && text.charAt(i) !== '\n') i += 1
      continue
    }
    if (ch === '/' && text.charAt(i + 1) === '*') {
      i += 2
      while (i < text.length && !(text.charAt(i) === '*' && text.charAt(i + 1) === '/')) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** String-aware removal of a comma followed only by whitespace before `]` or `}`. */
function stripTrailingCommas(text: string): string {
  let out = ''
  let inString = false
  let i = 0
  while (i < text.length) {
    const ch = text.charAt(i)
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += text.charAt(i + 1)
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text.charAt(j))) j += 1
      if (text.charAt(j) === ']' || text.charAt(j) === '}') {
        i += 1
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

export function jsonPrepass(text: string): string {
  return stripTrailingCommas(stripComments(text))
}
