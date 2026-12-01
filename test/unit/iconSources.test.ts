import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `steward/`.
const here = dirname(fileURLToPath(import.meta.url))
const assetsDir = join(here, '..', '..', 'assets')
const themeCss = join(here, '..', '..', 'src', 'renderer', 'theme.css')

const read = (name: string) => readFileSync(join(assetsDir, name), 'utf8')
const SVGS = ['icon.svg', 'icon-small.svg']

const attrs = (tag: string, name: string) => {
  const found = tag.match(new RegExp(`${name}="([^"]+)"`))
  if (!found?.[1]) throw new Error(`no ${name} on ${tag.slice(0, 40)}`)
  const value = Number(found[1])
  if (!Number.isFinite(value)) throw new Error(`${name} is not a number: ${found[1]}`)
  return value
}

/** The first capture of `pattern`, as a number. */
const attrsOf = (svg: string, pattern: RegExp) => {
  const found = svg.match(pattern)
  if (!found?.[1]) throw new Error(`no match for ${pattern}`)
  const value = Number(found[1])
  if (!Number.isFinite(value)) throw new Error(`not a number: ${found[1]}`)
  return value
}

/** The one `<rect>` carrying a stroke: the hairline that traces the tile's edge. */
const borderRect = (svg: string) => {
  const found = svg.match(/<rect [^>]*stroke-width="[^"]+"[^>]*\/>/)
  if (!found) throw new Error('no stroked rect found')
  return found[0]
}

/** The clip-path rect, which is what defines the silhouette. */
const clipRect = (svg: string) => {
  const found = svg.match(/<clipPath id="square">\s*(<rect [^>]*\/>)/)
  if (!found?.[1]) throw new Error('no clipPath rect found')
  return found[1]
}

/**
 * SVG centres a stroke on its path, so a border rect drawn on the tile's own edge puts half its
 * width *outside* the tile. The icon shipped that way: a 6px stroke on the 824px tile rendered an
 * 830x830 silhouette with three white pixels proud of the rounded rectangle on every side — a halo
 * in the Dock, which does not mask app icons. Nothing caught it, because the icns is a hand-built
 * binary and `cssBundle.test.ts` covers stylesheets, not assets.
 *
 * Asserted on the source rather than the render, so this needs no image library — see the
 * dependency budget in AGENTS.md.
 */
describe.each(SVGS)('the border hairline in %s', (name) => {
  const svg = read(name)
  const border = borderRect(svg)
  const clip = clipRect(svg)
  const half = attrs(border, 'stroke-width') / 2

  it('sits wholly inside the tile, so the silhouette is the clip-path and nothing wider', () => {
    expect(attrs(border, 'x') - half).toBe(attrs(clip, 'x'))
    expect(attrs(border, 'y') - half).toBe(attrs(clip, 'y'))
    expect(attrs(border, 'width') + 2 * half).toBe(attrs(clip, 'width'))
    expect(attrs(border, 'height') + 2 * half).toBe(attrs(clip, 'height'))
  })

  it('traces the tile corner, so its outer edge is flush rather than floating inside it', () => {
    // Arc centres coincide when the inset radius absorbs the same half-stroke.
    for (const r of ['rx', 'ry']) {
      expect(attrs(border, r) + half).toBe(attrs(clip, r))
    }
    // A radius that differs between the axes would round the corner into an ellipse.
    expect(attrs(border, 'rx')).toBe(attrs(border, 'ry'))
    expect(attrs(clip, 'rx')).toBe(attrs(clip, 'ry'))
  })
})

/**
 * The halo was one element escaping the tile; the star could escape it the same way. Rather than
 * bound each shape, every drawn element lives inside the clip group — so the silhouette is the
 * clipPath rect by construction and there is no geometry left to assert.
 */
describe.each(SVGS)('the drawing in %s', (name) => {
  it('is wholly inside the clip group, so no shape can reach past the silhouette', () => {
    const svg = read(name).replace(/<!--[\s\S]*?-->/g, '')
    const parts = svg.split('</defs>')
    const [head, tail] = parts
    if (parts.length !== 2 || !head || !tail) throw new Error('expected exactly one </defs>')
    const body = tail.replace('</svg>', '').trim()

    // Nothing is drawn before the defs either, which the body check alone would never see.
    expect(head.replace(/<defs>[\s\S]*/, '').trim()).toMatch(/^<svg [^>]*>$/)

    // Stripping the group with a greedy match would run to the *last* `</g>` and swallow anything
    // that had escaped in between, so the clip group is pinned to both ends of the body instead.
    expect(body.startsWith('<g clip-path="url(#square)">')).toBe(true)
    expect(body.endsWith('</g>')).toBe(true)

    // And it is one group, not the first of several: the nesting may only return to the top on
    // the last tag of all, which is the clip group's own close.
    const tags = body.match(/<g\b|<\/g>/g) ?? []
    let depth = 0
    tags.forEach((tag, index) => {
      depth += tag === '</g>' ? -1 : 1
      expect(depth).toBeGreaterThanOrEqual(0)
      expect(depth === 0).toBe(index === tags.length - 1)
    })
  })
})

/**
 * `icon-small.svg` exists only to drop the ring, spokes and ticks, which fall below a pixel at the
 * 16-point sizes and smear across the star. Everything else has to stay identical, or a retint of
 * one file silently ships an icon whose smallest sizes are a different colour.
 */
describe('icon-small.svg', () => {
  const full = read('icon.svg')
  const small = read('icon-small.svg')

  it('keeps the canvas, defs, background and border of icon.svg', () => {
    const shared = /<svg [^>]*>|<defs>[\s\S]*?<\/defs>|<rect x="100"[^>]*\/>|<circle cx="430"[^>]*\/>|<rect [^>]*stroke-width="[^"]+"[^>]*\/>/g
    // Asserted for length too: two nulls, or two equally partial matches, are equal to each other.
    expect(small.match(shared)).toHaveLength(5)
    expect(small.match(shared)).toEqual(full.match(shared))
  })

  it('keeps the star on the same three fills, so only its scale differs', () => {
    const fills = (svg: string) => [...svg.matchAll(/<path d="M512 [^"]*Z" fill="(#[0-9a-f]{6})"\/>/g)].map((m) => m[1])
    expect(fills(small)).toHaveLength(3)
    expect(fills(small)).toEqual(fills(full))
  })

  /**
   * The scale is the whole difference between the two files, so it is the one thing worth pinning.
   * It caught nothing during review only because a wrong hub radius was spotted by eye first.
   */
  it('scales every point of the star, and the hub, by 1.15', () => {
    const points = (svg: string) =>
      [...svg.matchAll(/<path d="(M512 [^"]*Z)" fill="#[0-9a-f]{6}"\/>/g)].flatMap((m) =>
        // Signed and fractional, so a later `L 584.5 440` shifts no index and reddens nothing.
        [...m[1]!.matchAll(/-?\d+(?:\.\d+)?/g)].map((n) => Number(n[0]) - 512),
      )
    const hub = (svg: string) => attrsOf(svg, /<circle cx="512" cy="512" r="(\d+)" fill="url\(#hub\)"\/>/)

    const [from, to] = [points(full), points(small)]
    expect(from).toHaveLength(to.length)
    expect(from.length).toBeGreaterThan(20)

    // Measured from the centre, since the star grows outward from it. A point *on* the centre has
    // no ratio to take, and has to stay there. The rounded inner offset (72 -> 83) lands at 1.153,
    // so the band is wider than `toBeCloseTo(1.15, 2)` would allow.
    from.forEach((offset, i) => {
      if (offset === 0) expect(to[i]).toBe(0)
      else expect(to[i]! / offset).toBeGreaterThan(1.14)
      if (offset !== 0) expect(to[i]! / offset).toBeLessThan(1.16)
    })
    expect(hub(small) / hub(full)).toBeCloseTo(1.15, 2)
  })

  it('draws no stroked shape but the border, so the ring, spokes and ticks are all gone', () => {
    expect(small.match(/stroke-width/g)).toHaveLength(1)
    expect(full.match(/stroke-width/g)!.length).toBeGreaterThan(1)
  })
})

/**
 * The icon cannot read `var()` — it is a build asset, outside the reach of the rule in AGENTS.md
 * and of `cssBundle.test.ts`. So the values it copies from the palette are checked against it here,
 * and a retint of `theme.css` reddens this instead of leaving the icon on the old palette.
 */
describe('the icon palette', () => {
  const theme = readFileSync(themeCss, 'utf8')
  const token = (name: string) => {
    const found = theme.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`))
    if (!found?.[1]) throw new Error(`no --${name} in theme.css`)
    return found[1]
  }

  it.each(SVGS)('tracks the theme tokens in %s', (name) => {
    const svg = read(name)
    for (const t of ['bg-sidebar', 'hue-orange', 'fg']) {
      expect(svg).toContain(token(t))
    }
  })

  it.each(SVGS)('spends no raw white in %s, so the hairline stays on the palette', (name) => {
    const drawn = read(name).replace(/<!--[\s\S]*?-->/g, '')
    expect(drawn).not.toMatch(/#fff\b|#ffffff|\bwhite\b|rgb\(\s*255/i)
  })
})

/**
 * `icons.lock` is a fingerprint, not a validator: it proves the binaries are what the script last
 * wrote, never that the script wrote something macOS can read. A typo'd OSType, a duplicate slot or
 * a slip in the `length + 8` arithmetic would all regenerate into a matching lock and ship. This
 * parses the container the way `iconutil` does, which is the one check independent of the lock.
 */
describe('assets/icon.icns', () => {
  // In `iconutil`'s order, which a reader that takes the first chunk depends on — see SLOTS in
  // scripts/build-icons.mjs. 1Password's prompt drew a stretched 16-pixel icp4 when it led.
  const SLOTS: ReadonlyArray<readonly [string, number]> = [
    ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512],
    ['ic09', 512], ['ic10', 1024], ['icp5', 32], ['ic11', 32], ['icp4', 16],
  ]
  const icns = readFileSync(join(assetsDir, 'icon.icns'))
  const png = readFileSync(join(assetsDir, 'icon.png'))

  const chunks = () => {
    const found: Array<[string, Buffer]> = []
    let at = 8
    while (at < icns.length) {
      const length = icns.readUInt32BE(at + 4)
      if (length < 8 || at + length > icns.length) throw new Error(`bad length at ${at}`)
      found.push([icns.toString('ascii', at, at + 4), icns.subarray(at + 8, at + length)])
      at += length
    }
    return found
  }

  it('declares its own length, so the walk lands exactly on the end', () => {
    expect(icns.toString('ascii', 0, 4)).toBe('icns')
    expect(icns.readUInt32BE(4)).toBe(icns.length)
    expect(chunks()).toHaveLength(SLOTS.length)
  })

  it('carries every slot macOS asks for, each a PNG of the size its type promises', () => {
    expect(chunks().map(([type]) => type)).toEqual(SLOTS.map(([type]) => type))

    chunks().forEach(([type, payload], i) => {
      expect(payload.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'))
      // The PNG spec puts IHDR first, so width and height sit at fixed offsets in any encoder's
      // output. Both are checked: a non-square slot would otherwise pass on its width alone.
      const size = SLOTS[i]![1]
      expect([type, payload.readUInt32BE(16), payload.readUInt32BE(20)]).toEqual([type, size, size])
    })
  })

  /**
   * The only check on the `src` column of the build script's slot table, and so the only test of
   * what `icon-small.svg` exists for. Both slots are 32 pixels, but ic11 is 16 points at 2x and
   * takes the simplified drawing while icp5 is 32 points at 1x and takes the full one — so if they
   * ever render equal, the split by point size has collapsed and the Dock's smallest icon is the
   * smeared art again. Nothing else would notice: the types, sizes and hashes all stay valid.
   */
  it('draws the two 32-pixel slots from different files, since they are different point sizes', () => {
    const bySlot = new Map(chunks())
    expect(bySlot.get('icp5')).not.toEqual(bySlot.get('ic11'))
  })

  it('holds icon.png in its largest slot, so the two artefacts cannot disagree', () => {
    expect(chunks().find(([type]) => type === 'ic10')?.[1]).toEqual(png)
    expect(png.readUInt32BE(16)).toBe(1024)
  })
})

/**
 * The SVGs are the source; `icon.png` and `icon.icns` are checked-in binaries that `electron-
 * builder` ships and no test can render without an image library. Editing an SVG and forgetting
 * `npm run build:icons` would leave the old art in the package with the whole suite green — which
 * is exactly how the halo reached a build. The lock file closes that gap for the price of a hash.
 */
describe('assets/icons.lock', () => {
  const LOCKED = [...SVGS, 'icon.png', 'icon.icns']

  it('matches every file on disk, so neither side is a build behind', () => {
    const lock: Record<string, string> = JSON.parse(read('icons.lock'))

    expect(Object.keys(lock).sort()).toEqual([...LOCKED].sort())
    for (const name of LOCKED) {
      const onDisk = createHash('sha256').update(readFileSync(join(assetsDir, name))).digest('hex')
      // Run `npm run build:icons` if this fails. A librsvg upgrade can shift the encoder's output
      // and redden it with nothing else changed, which is a rebuild worth knowing you need.
      expect(onDisk, `${name} does not match icons.lock`).toBe(lock[name])
    }
  })
})
