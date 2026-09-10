import { describe, expect, it } from 'vitest'
import { createMonacoBuffer, editorOptions } from '../../src/renderer/editor.ts'
import { monaco } from '../../src/renderer/monaco.ts'

// A live editor is not testable here: happy-dom does no layout, and Monaco's first render reaches
// for a canvas it does not have. What the editor does with these options is checked for real by
// `npm run verify:monaco`; this pins the options themselves.
describe('editorOptions', () => {
  it('sets Steward’s choices and nothing else', () => {
    expect(editorOptions(false)).toEqual({
      theme: 'vs-dark',
      fontFamily: expect.stringContaining('SF Mono'),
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
  it('names the model by its file and indents with four spaces', () => {
    const buffer = createMonacoBuffer('/root/a.ts', 'one\ntwo')
    const model = monaco.editor.getModel(monaco.Uri.file('/root/a.ts'))

    expect(model?.getValue()).toBe('one\ntwo')
    expect(model?.getOptions().tabSize).toBe(4)
    expect(model?.getOptions().insertSpaces).toBe(true)

    buffer.dispose()
    expect(monaco.editor.getModel(monaco.Uri.file('/root/a.ts'))).toBeNull()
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
