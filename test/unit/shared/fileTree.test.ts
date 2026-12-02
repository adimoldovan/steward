import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ancestorsToReveal,
  categoryFor,
  compareEntries,
  iconFor,
  type SortableEntry,
} from '../../../src/shared/fileTree.ts'

function entry(name: string, isDirectory: boolean): SortableEntry {
  return { name, isDirectory }
}

describe('compareEntries', () => {
  it('orders directories first, then numeric case-insensitive name', () => {
    const entries = [
      entry('file10.txt', false),
      entry('a.txt', false),
      entry('src', true),
      entry('file2.txt', false),
      entry('b.txt', false),
      entry('Apps', true),
    ]
    const sorted = [...entries].sort(compareEntries).map((e) => e.name)
    expect(sorted).toEqual(['Apps', 'src', 'a.txt', 'b.txt', 'file2.txt', 'file10.txt'])
  })

  it('is accent-aware: case-insensitive but not diacritic-insensitive', () => {
    const entries = [entry('résumé.txt', false), entry('resume.txt', false)]
    const sorted = [...entries].sort(compareEntries).map((e) => e.name)
    expect(sorted).toEqual(['resume.txt', 'résumé.txt'])
  })
})

describe('ancestorsToReveal', () => {
  it.each([
    ['full paths, outermost first', '/Users/me/project/src/app/main.ts', '/Users/me/project', ['/Users/me/project/src', '/Users/me/project/src/app']],
    ['nothing for a top-level file', '/r/file.txt', '/r', []],
    ['nothing for a target outside the root', '/other/file.txt', '/r', []],
    ['a root with a trailing "." segment, normalized', '/Users/me/project/src/app/main.ts', '/Users/me/project/.', ['/Users/me/project/src', '/Users/me/project/src/app']],
    ['a root with a doubled slash, normalized', '/a//b/src/nested/file.txt', '/a//b', ['/a/b/src', '/a/b/src/nested']],
  ])('lists %s', (_name, target, root, expected) => {
    expect(ancestorsToReveal(target, root)).toEqual(expected)
  })
})

describe('categoryFor', () => {
  it.each([
    ['a known extension', 'app.ts', 'code'],
    ['the last extension of a multi-dot name', 'bundle.tar.gz', 'archive'],
    ['an extension in any case', 'Main.SWIFT', 'swift'],
    ['an extensionless dotfile by name', '.gitignore', 'config'],
    ['an extensionless name in any case', 'Makefile', 'config'],
    ['a dotfile whose extension wins over its name', '.swiftlint.yml', 'data'],
    ['an extension over the name it shares with a dotfile', 'prod.env', 'data'],
    ['the dotfile itself by name', '.env', 'config'],
    ['an unknown type as generic', 'notes.xyz', 'generic'],
    ['the basename, not a dot elsewhere in the path', '/a/b.c/README', 'text'],
  ])('classifies %s', (_name, input, category) => {
    expect(categoryFor(input)).toBe(category)
  })
})

describe('iconFor', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const codiconCss = readFileSync(join(here, '..', '..', '..', 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'), 'utf8')

  // One file per category, so a codicon renamed upstream or mistyped here draws as a blank box.
  it.each(['main.swift', 'index.js', 'page.html', 'style.css', 'data.json', 'README.md', 'report.pdf', 'photo.png', 'archive.zip', 'run.sh', 'app.cfg', 'notes.xyz'])(
    'gives %s a codicon that exists in the codicon stylesheet',
    (name) => {
      expect(codiconCss).toContain(`.codicon-${iconFor(name)}:before`)
    },
  )
})
