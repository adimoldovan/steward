'use strict'

// A stand-in for Claude's status reports, for `workspaceStatus.spec.ts`. It asks the terminal
// whether it supports OSC 7501, as Claude does, and prints STATUS-REPLY once it has the answer.
// Then each key sends one report: w working, b blocked, d done, x clear, and t a background task
// that is blocked. After t it prints TASK-SENT, so the spec knows the report has gone through.

const out = process.stdout
const report = (state) => out.write(`\u001b]7501;state=${state}:app=claude-code\u0007`)

process.stdin.setRawMode(true)
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('latin1')
  if (text.includes('\u001b]7501;?\u0007')) out.write('STATUS-REPLY\r\n')
  if (text === 'w') report('working')
  if (text === 'b') report('blocked:kind=question')
  if (text === 'd') report('done')
  if (text === 'x') out.write('\u001b]7501;state=clear\u0007')
  if (text === 't') {
    report('blocked:id=task1')
    out.write('TASK-SENT\r\n')
  }
})
out.write('\u001b]7501;?\u0007')
