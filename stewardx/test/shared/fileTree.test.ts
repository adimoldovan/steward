import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ancestorsToReveal,
  categoryFor,
  compareEntries,
  DEFAULT_IGNORED_NAMES,
  type FileTreeNode,
  iconFor,
} from '../../src/shared/fileTree.ts'

function entry(name: string, isDirectory: boolean): FileTreeNode {
  return { path: `/root/${name}`, name, isDirectory, children: isDirectory ? [] : null }
}

describe('DEFAULT_IGNORED_NAMES', () => {
  it('matches FileNode.defaultIgnoredNames verbatim', () => {
    expect(DEFAULT_IGNORED_NAMES).toEqual([
      '.git',
      '.svn',
      '.hg',
      '.DS_Store',
      'node_modules',
      '.build',
      '.swiftpm',
      'DerivedData',
      'Pods',
      'Carthage',
      '.venv',
      'venv',
      '__pycache__',
      '.mypy_cache',
      '.pytest_cache',
      '.gradle',
      'target',
    ])
  })
})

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
})

describe('ancestorsToReveal', () => {
  it('lists ancestors outermost first', () => {
    const revealed = ancestorsToReveal(
      '/Users/me/project/src/app/main.ts',
      '/Users/me/project',
    )
    expect(revealed).toEqual(['/Users/me/project/src', '/Users/me/project/src/app'])
  })

  it('returns full paths, not bare names', () => {
    const revealed = ancestorsToReveal('/r/src/file.txt', '/r')
    expect(revealed).toEqual(['/r/src'])
  })

  it('is empty for a top-level file', () => {
    expect(ancestorsToReveal('/r/file.txt', '/r')).toEqual([])
  })

  it('is empty for a target outside the root', () => {
    expect(ancestorsToReveal('/other/file.txt', '/r')).toEqual([])
  })

  it('walks the full chain', () => {
    const revealed = ancestorsToReveal('/r/a/b/c/file.txt', '/r')
    expect(revealed).toEqual(['/r/a', '/r/a/b', '/r/a/b/c'])
  })

  it('does not match a sibling with a shared prefix', () => {
    const revealed = ancestorsToReveal('/r/src-lib/file.txt', '/r')
    expect(revealed).toEqual(['/r/src-lib'])
  })

  it('descends through every segment between root and target', () => {
    const revealed = ancestorsToReveal('/r/link/nested/file.txt', '/r')
    expect(revealed).toEqual(['/r/link', '/r/link/nested'])
  })
})

describe('categoryFor', () => {
  it('maps known extensions to their category', () => {
    const cases: Array<[string, string]> = [
      ['main.swift', 'swift'],
      ['index.js', 'code'],
      ['app.ts', 'code'],
      ['page.html', 'markup'],
      ['style.css', 'stylesheet'],
      ['data.json', 'data'],
      ['notes.yaml', 'data'],
      ['README.md', 'text'],
      ['report.pdf', 'document'],
      ['photo.png', 'image'],
      ['archive.zip', 'archive'],
      ['bundle.tar.gz', 'archive'],
      ['run.sh', 'shell'],
      ['app.cfg', 'config'],
    ]
    for (const [name, category] of cases) {
      expect(categoryFor(name), name).toBe(category)
    }
  })

  it('matches extensions case-insensitively', () => {
    expect(categoryFor('Main.SWIFT')).toBe('swift')
  })

  it('classifies extensionless dotfiles and names', () => {
    expect(categoryFor('.gitignore')).toBe('config')
    expect(categoryFor('Makefile')).toBe('config')
    expect(categoryFor('Rakefile')).toBe('code')
    expect(categoryFor('README')).toBe('text')
  })

  it('lets extension take precedence over name', () => {
    expect(categoryFor('.swiftlint.yml')).toBe('data')
    expect(categoryFor('prod.env')).toBe('data')
    expect(categoryFor('.env')).toBe('config')
  })

  it('falls back to generic for unknown types', () => {
    expect(categoryFor('notes.xyz')).toBe('generic')
  })
})

describe('iconFor', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const codiconCss = readFileSync(
    join(here, '..', '..', 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'),
    'utf8',
  )

  it('returns a codicon name that exists in the codicon stylesheet', () => {
    const names = [
      iconFor('main.swift'),
      iconFor('index.js'),
      iconFor('page.html'),
      iconFor('style.css'),
      iconFor('data.json'),
      iconFor('README.md'),
      iconFor('report.pdf'),
      iconFor('photo.png'),
      iconFor('archive.zip'),
      iconFor('run.sh'),
      iconFor('app.cfg'),
      iconFor('notes.xyz'),
    ]
    for (const name of names) {
      expect(codiconCss, name).toContain(`.codicon-${name}:before`)
    }
  })
})
