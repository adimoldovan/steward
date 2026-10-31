// Regenerates assets/icon.png, assets/icon.icns and assets/icons.lock from the two source SVGs.
// Run it with `npm run build:icons` after editing either SVG. It is deliberately not part of
// `build`, `package` or `ci`: rsvg-convert is an external binary this repo does not declare, and a
// machine without it would fail the pipeline. What runs everywhere instead is iconSources.test.ts,
// which compares the lock file's hashes and so reddens when an SVG moves ahead of the binaries.
//
// `iconutil -c icns` and every `sips` write fail under the agent sandbox — both go through the real
// /var/folders temp directory — so the ICNS container is written here instead: an 'icns' header
// carrying the file length, then one chunk per slot as OSType + be_uint32(len(png) + 8) + png.
// `iconutil -c iconset` does run, and round-tripping the result is the check worth making after
// touching this script.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const assets = fileURLToPath(new URL('../assets/', import.meta.url))
const FULL = 'icon.svg'
const SMALL = 'icon-small.svg'

/**
 * The ICNS slots, in the order `iconutil` writes them: ic12 first, the 16-point slots last. The
 * order is not free. Some readers take the first chunk and scale it — 1Password's access prompt
 * stretched icp4 to ~64 points when it led the file, a 16-pixel blur next to every other app.
 * icp4 and ic11 are the two *16-point* slots (ic11 is 16x16@2x, so 32 pixels of a 16-point box)
 * and take the simplified artwork; icp5 is 32x32 at @1x and takes the full drawing.
 */
const SLOTS = [
  { type: 'ic12', size: 64, src: FULL },
  { type: 'ic07', size: 128, src: FULL },
  { type: 'ic13', size: 256, src: FULL },
  { type: 'ic08', size: 256, src: FULL },
  { type: 'ic14', size: 512, src: FULL },
  { type: 'ic09', size: 512, src: FULL },
  { type: 'ic10', size: 1024, src: FULL },
  { type: 'icp5', size: 32, src: FULL },
  { type: 'ic11', size: 32, src: SMALL },
  { type: 'icp4', size: 16, src: SMALL },
]

try {
  execFileSync('rsvg-convert', ['--version'], { stdio: 'ignore' })
} catch {
  console.error('rsvg-convert not found. Install it with `brew install librsvg`.')
  process.exit(1)
}

// Each SVG is read exactly once and piped to rsvg on stdin. Letting rsvg open the files itself
// would read them eleven times over about a second, so an edit landing mid-run could put one
// drawing in some slots and another in the rest — and hash a third into the lock.
const source = Object.fromEntries([FULL, SMALL].map((name) => [name, readFileSync(join(assets, name))]))

const render = (src, size) =>
  execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size)], {
    input: source[src],
    maxBuffer: 8 << 20,
  })

const chunk = (type, png) => {
  const header = Buffer.alloc(8)
  header.write(type, 0, 'ascii')
  header.writeUInt32BE(png.length + 8, 4)
  return [header, png]
}

const rendered = new Map()
for (const { type, size, src } of SLOTS) {
  rendered.set(type, render(src, size))
}

const png = rendered.get('ic10')
const body = Buffer.concat(SLOTS.flatMap(({ type }) => chunk(type, rendered.get(type))))
// The file header has the same shape as a chunk: magic, then the total length it prefixes.
const icns = Buffer.concat(chunk('icns', body))

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex')
const lock = {
  [FULL]: sha(source[FULL]),
  [SMALL]: sha(source[SMALL]),
  'icon.png': sha(png),
  'icon.icns': sha(icns),
}

// Written only once every render has succeeded, so a failure part-way leaves the previous set
// intact rather than a new icon.png beside a stale icon.icns.
writeFileSync(join(assets, 'icon.png'), png)
writeFileSync(join(assets, 'icon.icns'), icns)
writeFileSync(join(assets, 'icons.lock'), `${JSON.stringify(lock, null, 2)}\n`)

console.log(`Wrote assets/icon.png, assets/icon.icns (${SLOTS.length} slots) and assets/icons.lock`)
