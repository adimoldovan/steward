'use strict'

// A mouse-tracking program for `mouse.spec.ts`, copied into the fixture directory by
// `launchApp.ts` and run there as `node mouse-probe.cjs`.
//
// It starts in X10 (`?1000`) tracking, whose reports carry the column as a raw byte
// (`32 + col`) — so a click past column 95 is a byte above 127, which is exactly what the
// renderer→pty byte route has to deliver unmangled. Typing `S` adds SGR (`?1006`), whose
// reports are plain digits. Typing `q` quits.
//
// Every report is echoed as `PROBE-CLICK <encoding> <button> <col> <row> <M|m>`, in the
// terminal's own 1-based coordinates, so the spec can assert *where* the click landed.

const out = process.stdout

function announceSize() {
  out.write(`PROBE-READY ${out.columns} ${out.rows}\r\n`)
}

let pending = ''

function report(encoding, button, col, row, final) {
  out.write(`PROBE-CLICK ${encoding} ${button} ${col} ${row} ${final}\r\n`)
}

/** Consumes one report or one command byte. Returns false when the tail is incomplete. */
function step() {
  if (pending.length === 0) return false

  const sgr = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(pending)
  if (sgr !== null) {
    report('SGR', sgr[1], sgr[2], sgr[3], sgr[4])
    pending = pending.slice(sgr[0].length)
    return true
  }

  if (pending.startsWith('\x1b[M')) {
    if (pending.length < 6) return false
    const button = pending.charCodeAt(3) - 32
    report('X10', button, pending.charCodeAt(4) - 32, pending.charCodeAt(5) - 32, button === 3 ? 'm' : 'M')
    pending = pending.slice(6)
    return true
  }

  // A partial escape sequence: wait for the rest rather than eating the ESC as a command.
  if ('\x1b['.startsWith(pending) || pending.startsWith('\x1b[')) return false

  const command = pending.charAt(0)
  pending = pending.slice(1)
  if (command === 'S') {
    out.write('\x1b[?1006h')
    out.write('PROBE-MODE SGR\r\n')
  } else if (command === 'q') {
    out.write('\x1b[?1006l\x1b[?1000l')
    process.exit(0)
  }
  return true
}

process.stdin.setRawMode(true)
process.stdin.resume()
// 'binary' (latin1) keeps one byte per character, so an X10 column above 95 stays readable.
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('binary')
  while (step()) {
    // Each pass consumes one report or one command byte.
  }
})

out.write('\x1b[?1000h')
out.on('resize', announceSize)
announceSize()
