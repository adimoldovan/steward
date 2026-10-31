import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { bufferURI, createMonacoBuffer, editorOptions, pasteLink, type PasteLinkEditor } from '../../../src/renderer/editor.ts'
import { EDITOR_THEME, monaco } from '../../../src/renderer/monaco.ts'
import { until } from '../helpers/wait.ts'

// Resolved from this file, not from `process.cwd()`, as the other CSS-reading tests are.
const here = dirname(fileURLToPath(import.meta.url))
const theme = readFileSync(join(here, '..', '..', '..', 'src', 'renderer', 'theme.css'), 'utf8')

/** The theme token's real value, so the font the editor asks for is the one the app defines. */
function themeToken(name: string): string {
  const match = new RegExp(`${name}:([^;]*);`).exec(theme)
  if (match?.[1] === undefined) throw new Error(`theme.css defines no ${name}`)
  return match[1].trim()
}

// happy-dom loads no stylesheet, so the token is set here rather than by `theme.css` itself — the
// value is the file's own, so a renamed or deleted token fails this rather than silently falling back.
const editorFont = themeToken('--font-mono')
document.documentElement.style.setProperty('--font-mono', editorFont)

afterEach(() => {
  for (const model of monaco.editor.getModels()) model.dispose()
})

// A live editor is not testable here: happy-dom does no layout, and Monaco's first render reaches
// for a canvas it does not have. What the editor does with these options is checked for real by
// `npm run verify:monaco`; this pins the options themselves.
describe('editorOptions', () => {
  it('sets the Swift app’s choices and nothing else', () => {
    expect(editorOptions(false)).toEqual({
      theme: EDITOR_THEME,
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

  // Folding, the folding ribbon and bracket-pair emphasis are all on by default in Monaco and
  // stay on.
  it('leaves folding, the folding ribbon and bracket-pair emphasis alone', () => {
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
    const buffer = createMonacoBuffer('/root/a.ts', 'one\ntwo', 'w1')
    const model = monaco.editor.getModel(bufferURI('/root/a.ts', 'w1'))

    expect(model?.getValue()).toBe('one\ntwo')
    // The path is what Monaco resolves the language from, so the scope must not disturb it.
    expect(model?.uri.path).toBe('/root/a.ts')
    expect(model?.getLanguageId()).toBe('typescript')

    buffer.dispose()
    expect(monaco.editor.getModel(bufferURI('/root/a.ts', 'w1'))).toBeNull()
  })

  // Monaco throws on a second model for one URI. Two workspaces can hold the same absolute path
  // open at once — a plain worktree shares its parent's folder by design — and the viewer now keeps
  // one document store per workspace, so both models are alive together. Unscoped, the second
  // `createModel` threw inside the document's load, leaving the tab spinning for ever with an
  // unhandled rejection and no message.
  it('gives two workspaces sharing a folder two independent buffers for one path', () => {
    const a = createMonacoBuffer('/shared/notes.md', 'from a', 'w1')
    const b = createMonacoBuffer('/shared/notes.md', 'from b', 'w2')

    b.setValue('edited in b')
    expect(a.getValue()).toBe('from a')
    expect(b.getValue()).toBe('edited in b')
    expect(monaco.editor.getModel(bufferURI('/shared/notes.md', 'w1'))?.getLanguageId()).toBe('markdown')

    // And one closing does not take the other's model with it.
    a.dispose()
    expect(monaco.editor.getModel(bufferURI('/shared/notes.md', 'w2'))?.getValue()).toBe('edited in b')
    b.dispose()
  })

  // Monaco reads a file's own indentation as it creates the model, and `editorOptions`' four spaces
  // are the fallback for a file that shows no sign of one. Writing them back over the model
  // afterwards would make every tab-indented file save with spaces.
  it('keeps the indentation the file itself uses', () => {
    createMonacoBuffer('/root/tabs.ts', 'function f() {\n\treturn 1\n}\n', 'w1')
    const tabbed = monaco.editor.getModel(bufferURI('/root/tabs.ts', 'w1'))
    expect(tabbed?.getOptions().insertSpaces).toBe(false)

    createMonacoBuffer('/root/flat.ts', 'one\ntwo\n', 'w1')
    const flat = monaco.editor.getModel(bufferURI('/root/flat.ts', 'w1'))
    expect(flat?.getOptions().insertSpaces).toBe(true)
    expect(flat?.getOptions().tabSize).toBe(4)
  })

  // `editor.api.js` registers no grammar of its own, so a file would colour as plain text.
  it('resolves a grammar from the file name', () => {
    createMonacoBuffer('/root/app.ts', 'const x = 1', 'w1')
    createMonacoBuffer('/root/page.css', 'a { color: red }', 'w1')
    createMonacoBuffer('/root/notes.txt', 'hello', 'w1')

    expect(monaco.editor.getModel(bufferURI('/root/app.ts', 'w1'))?.getLanguageId()).toBe('typescript')
    expect(monaco.editor.getModel(bufferURI('/root/page.css', 'w1'))?.getLanguageId()).toBe('css')
    expect(monaco.editor.getModel(bufferURI('/root/notes.txt', 'w1'))?.getLanguageId()).toBe('plaintext')
  })

  // The package registers no JSON grammar, so `.json` is mapped onto the JavaScript one. The `.js`
  // line is the control: that must not cost `javascript` the extension it was registered with.
  it('colours a JSON file, without costing JavaScript its own extensions', async () => {
    createMonacoBuffer('/root/package.json', '{ "name": "x" }', 'w1')
    createMonacoBuffer('/root/app.js', 'const x = 1', 'w1')
    const json = monaco.editor.getModel(bufferURI('/root/package.json', 'w1'))
    if (json === null) throw new Error('the JSON buffer built no model')

    expect(json.getLanguageId()).toBe('javascript')
    expect(monaco.editor.getModel(bufferURI('/root/app.js', 'w1'))?.getLanguageId()).toBe('javascript')

    // The grammar itself arrives a beat later, on the dynamic import `basic-languages` defers it
    // behind. The language id alone would read as a pass over a file that never coloured at all.
    const tokens = (): readonly monaco.Token[] => monaco.editor.tokenize(json.getValue(), json.getLanguageId())[0] ?? []
    await until(() => tokens().length > 1)
    expect(tokens().map((token) => token.type)).toContain('string.js')
  })

  it('reports an edit through the change event the document model listens on', () => {
    const buffer = createMonacoBuffer('/root/b.ts', 'one', 'w1')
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

describe('pasteLink', () => {
  it('leaves a paste into Monaco’s own widgets (Find/Replace, the command palette) alone', () => {
    const buffer = createMonacoBuffer('/repo/README.md', 'click here to go', 'w1')
    const model = monaco.editor.getModel(bufferURI('/repo/README.md', 'w1'))!
    const selection = new monaco.Selection(1, 1, 1, 'click here'.length + 1)
    // A stub, not a live editor — happy-dom cannot render one (see the note above `editorOptions`).
    // Read methods throw if the guard is missing and the handler reaches for them anyway.
    const stub: PasteLinkEditor = {
      hasTextFocus: () => false,
      getModel: () => {
        throw new Error('pasteLink read the model despite the editor having no text focus')
      },
      getSelections: () => [selection],
      pushUndoStop: () => {
        throw new Error('pasteLink pushed an undo stop despite the editor having no text focus')
      },
      executeEdits: () => {
        throw new Error('pasteLink edited the buffer despite the editor having no text focus')
      },
    }
    const event = new ClipboardEvent('paste', { clipboardData: new DataTransfer(), cancelable: true })
    event.clipboardData!.setData('text/plain', 'https://example.com')

    pasteLink(stub, event)

    expect(model.getValue()).toBe('click here to go')
    expect(event.defaultPrevented).toBe(false)
    buffer.dispose()
  })
})
