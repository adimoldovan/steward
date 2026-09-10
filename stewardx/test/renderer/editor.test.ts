import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createMonacoBuffer, editorOptions } from '../../src/renderer/editor.ts'
import { monaco } from '../../src/renderer/monaco.ts'

// Resolved from this file, not from `process.cwd()`, as the other CSS-reading tests are.
const here = dirname(fileURLToPath(import.meta.url))
const theme = readFileSync(join(here, '..', '..', 'src', 'renderer', 'theme.css'), 'utf8')

/** The theme token's real value, so the font the editor asks for is the one the app defines. */
function themeToken(name: string): string {
  const match = new RegExp(`${name}:([^;]*);`).exec(theme)
  if (match?.[1] === undefined) throw new Error(`theme.css defines no ${name}`)
  return match[1].trim()
}

// happy-dom loads no stylesheet, so the token is set here rather than by `theme.css` itself — the
// value is the file's own, so a renamed or deleted token fails this rather than silently falling back.
const editorFont = themeToken('--vscode-editor-font-family')
document.documentElement.style.setProperty('--vscode-editor-font-family', editorFont)

afterEach(() => {
  for (const model of monaco.editor.getModels()) model.dispose()
})

// A live editor is not testable here: happy-dom does no layout, and Monaco's first render reaches
// for a canvas it does not have. What the editor does with these options is checked for real by
// `npm run verify:monaco`; this pins the options themselves.
describe('editorOptions', () => {
  it('sets Steward’s choices and nothing else', () => {
    expect(editorOptions(false)).toEqual({
      theme: 'vs-dark',
      fontFamily: editorFont,
      fontSize: 12,
      lineHeight: 1.2,
      tabSize: 4,
      insertSpaces: true,
      wordWrap: 'off',
      minimap: { enabled: false },
      lineNumbers: 'on',
      renderWhitespace: 'none',
      padding: { top: 8, bottom: 8 },
      automaticLayout: true,
    })
  })

  // Folding, the folding ribbon and bracket-pair emphasis are all off in Steward, and every one of
  // them is a workaround for a CodeEditSourceEditor crash (survey-viewer §6.1, §6.2). Monaco has
  // them on by default, and turning any of them off here would import a bug we do not have.
  it('leaves the three settings Steward had to give up alone', () => {
    const options = editorOptions(false)
    expect(options.folding).toBeUndefined()
    expect(options.foldingHighlight).toBeUndefined()
    expect(options.showFoldingControls).toBeUndefined()
    expect(options.bracketPairColorization).toBeUndefined()
  })

  it('turns wrapping on when the setting is on', () => {
    expect(editorOptions(true).wordWrap).toBe('on')
  })
})

describe('createMonacoBuffer', () => {
  it('names the model by its file, and lets go of it on dispose', () => {
    const buffer = createMonacoBuffer('/root/a.ts', 'one\ntwo')
    const model = monaco.editor.getModel(monaco.Uri.file('/root/a.ts'))

    expect(model?.getValue()).toBe('one\ntwo')

    buffer.dispose()
    expect(monaco.editor.getModel(monaco.Uri.file('/root/a.ts'))).toBeNull()
  })

  // Monaco reads a file's own indentation as it creates the model, and `editorOptions`' four spaces
  // are the fallback for a file that shows no sign of one. Writing them back over the model
  // afterwards would make every tab-indented file save with spaces.
  it('keeps the indentation the file itself uses', () => {
    createMonacoBuffer('/root/tabs.ts', 'function f() {\n\treturn 1\n}\n')
    const tabbed = monaco.editor.getModel(monaco.Uri.file('/root/tabs.ts'))
    expect(tabbed?.getOptions().insertSpaces).toBe(false)

    createMonacoBuffer('/root/flat.ts', 'one\ntwo\n')
    const flat = monaco.editor.getModel(monaco.Uri.file('/root/flat.ts'))
    expect(flat?.getOptions().insertSpaces).toBe(true)
    expect(flat?.getOptions().tabSize).toBe(4)
  })

  // `editor.api.js` registers no grammar of its own, so a file would colour as plain text.
  it('resolves a grammar from the file name', () => {
    createMonacoBuffer('/root/app.ts', 'const x = 1')
    createMonacoBuffer('/root/page.css', 'a { color: red }')
    createMonacoBuffer('/root/notes.txt', 'hello')

    expect(monaco.editor.getModel(monaco.Uri.file('/root/app.ts'))?.getLanguageId()).toBe('typescript')
    expect(monaco.editor.getModel(monaco.Uri.file('/root/page.css'))?.getLanguageId()).toBe('css')
    expect(monaco.editor.getModel(monaco.Uri.file('/root/notes.txt'))?.getLanguageId()).toBe('plaintext')
  })

  it('reports an edit through the change event the document model listens on', () => {
    const buffer = createMonacoBuffer('/root/b.ts', 'one')
    let changes = 0
    const subscription = buffer.onDidChangeContent(() => {
      changes += 1
    })

    buffer.setValue('one\n')
    expect(changes).toBe(1)
    expect(buffer.getValue()).toBe('one\n')

    subscription.dispose()
    buffer.setValue('three')
    expect(changes).toBe(1)
    buffer.dispose()
  })
})
