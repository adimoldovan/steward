import { h } from './dom.ts'
import { mountOverlay } from './overlay.ts'
import { subpath } from '../shared/worktreeFlows.ts'
import type { NewWorktreeSource } from '../shared/worktreeFlows.ts'
import type { ExistingWorktreesResult } from '../shared/gitWorktree.ts'
import {
  canUseWorktreeName,
  nextPromptName,
  nextSuggestedWorktreeName,
  promptHasContents,
  promptNameAfterFileLoad,
  worktreeNameLabel,
  type UsedNames,
} from '../shared/newWorktreeSheet.ts'

type Tab = 'blank' | 'existing' | 'prompt'

/**
 * The New Worktree sheet (ported from `Steward/Views/NewWorktreeSheet.swift`, survey-sheet-and-ui.md
 * §1-6): Blank, Existing and Prompt only — Issue, Pull Request and Linear stay Phase 7's, since
 * shipping them here would pull `gh`, the Fizzy CLI, the Linear API and a Keychain equivalent into
 * a phase whose subject is git worktrees. The sheet only *chooses* a source and hands it to
 * `onCreate`; every rule it applies
 * (name validation, the taken-name union, the Existing-tab filter, folder containment) is Task 2's,
 * Task 6's or this file's own pure statics in `shared/newWorktreeSheet.ts` — it decides nothing of
 * its own. `loadUsedNames`/`loadExistingWorktrees` are injected, exactly as Steward's own sheet
 * takes them as closures, so this module has no direct dependency on the git reader that produces
 * them and stays exercisable with fixtures.
 */
export interface NewWorktreeSheetOptions {
  /** The parent workspace's display name, for the subtitle and copy. */
  readonly parentName: string
  /** The parent's expanded path — what the Folder row's containment check and picker are rooted at.
   *  Only meaningful for a plain worktree, the only kind that can choose a folder. */
  readonly parentPath: string
  /** A generator-suggested, currently-unused name to prefill the Blank tab with. */
  readonly suggestedName: string
  /** Whether Create makes a plain worktree (f-189) rather than a branched git one — shows the
   *  Folder row and drops the Existing tab, which needs a repo to list worktrees from. */
  readonly isPlainWorktree: boolean
  /** The full set of names already taken under the parent (worktree children, local branches,
   *  sibling-container folders for a repo; worktree children, archived included, for a plain
   *  worktree) — one git call, so async; until it resolves — or if it resolves `null`, meaning
   *  "could not tell" (`UsedNames`'s own doc) — the sheet validates format only. */
  readonly loadUsedNames: () => Promise<UsedNames>
  /** The parent's linked worktrees that exist on disk but have no sidebar row — the Existing tab's
   *  list, already filtered by the caller (`unaddedWorktrees`) against every workspace's path. */
  readonly loadExistingWorktrees: () => Promise<ExistingWorktreesResult>
  /** Called with the chosen source and the Folder row's path (empty for a repo) when the user
   *  confirms. The caller creates the worktree; this sheet does not. */
  readonly onCreate: (source: NewWorktreeSource, folder: string) => void
}

/**
 * Opens the sheet, appended to the document via `mountOverlay` — no modal here registers with the
 * overlay counter by hand. Returns an idempotent closer, same as every other prompt/sheet here.
 */
export function openNewWorktreeSheet(options: NewWorktreeSheetOptions): () => void {
  let tab: Tab = 'prompt' // f-122: a plain "+" click lands on Prompt; the old fast path is ⇧-click, which skips this sheet.
  let usedNames: UsedNames = null
  let folder = ''

  let blankName = options.suggestedName

  let promptContents = ''
  let promptName = ''
  let promptAutoName = ''
  let promptError: string | null = null

  let existingResult: ExistingWorktreesResult | null = null
  let existingGeneration = 0
  let selectedExistingPath: string | null = null

  // ---- Folder row (plain worktree only, but built either way — harmless when never appended) ----

  function folderIsValid(): boolean {
    return !options.isPlainWorktree || subpath(folder, options.parentPath, window.stewardx.home) !== null
  }

  const folderErrorEl = h(
    'div',
    { class: 'new-worktree-sheet__error', hidden: true },
    `That folder is outside ${options.parentName}.`,
  )
  const folderInput = h('input', {
    class: 'new-worktree-sheet__field',
    type: 'text',
    placeholder: options.parentName,
    value: folder,
    onInput: (event: Event) => {
      folder = (event.target as HTMLInputElement).value
      refreshFolder()
      refreshFooter()
    },
  })
  async function chooseFolder(): Promise<void> {
    const picked = await window.stewardx.dialog.chooseFolder(options.parentPath)
    if (picked === null) return
    const relative = subpath(picked, options.parentPath, window.stewardx.home)
    folder = relative ?? picked
    folderInput.value = folder
    // Name the worktree after the picked folder while the name is still the generator's suggestion
    // — the folder is what the user came to work on, and typing it twice is the common case.
    if (relative !== null && relative !== '' && blankName === options.suggestedName) {
      blankName = relative.split('/').pop() ?? relative
      blankNameInput.value = blankName
      refreshBlank()
    }
    refreshFolder()
    refreshFooter()
  }
  const chooseFolderButton = h(
    'button',
    { class: 'new-worktree-sheet__choose', type: 'button', onClick: () => void chooseFolder() },
    'Choose…',
  )
  function refreshFolder(): void {
    folderErrorEl.hidden = folderIsValid()
  }
  const folderRowEl = h(
    'div',
    { class: 'new-worktree-sheet__folder-row' },
    h('label', { class: 'new-worktree-sheet__label' }, 'Folder'),
    h('div', { class: 'new-worktree-sheet__field-row' }, folderInput, chooseFolderButton),
    folderErrorEl,
  )

  // ---- Blank tab ----

  const blankLabelEl = h('div', { class: 'new-worktree-sheet__hint' })
  const blankNameInput = h('input', {
    class: 'new-worktree-sheet__field',
    type: 'text',
    placeholder: 'Worktree name',
    value: blankName,
    onInput: (event: Event) => {
      blankName = (event.target as HTMLInputElement).value
      refreshBlank()
      refreshFooter()
    },
    onKeydown: (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Enter' && canCreate()) confirm()
    },
  })
  const suggestButton = h(
    'button',
    {
      class: 'new-worktree-sheet__suggest',
      type: 'button',
      title: 'Suggest another name',
      onClick: () => {
        blankName = nextSuggestedWorktreeName(usedNames, blankName)
        blankNameInput.value = blankName
        refreshBlank()
        refreshFooter()
      },
    },
    '↻',
  )
  function refreshBlank(): void {
    blankLabelEl.textContent = worktreeNameLabel(blankName, usedNames)
  }
  const blankTabEl = h(
    'div',
    { class: 'new-worktree-sheet__tab-content' },
    h('label', { class: 'new-worktree-sheet__label' }, 'Name'),
    h('div', { class: 'new-worktree-sheet__field-row' }, blankNameInput, suggestButton),
    blankLabelEl,
  )

  // ---- Prompt tab ----

  const promptFileErrorEl = h('div', { class: 'new-worktree-sheet__error', hidden: true })
  const promptTextarea = h('textarea', {
    class: 'new-worktree-sheet__textarea',
    placeholder: 'Type or paste a prompt…',
    onInput: (event: Event) => {
      promptContents = (event.target as HTMLTextAreaElement).value
      promptError = null
      const next = nextPromptName(promptContents, promptName, promptAutoName)
      promptName = next.name
      promptAutoName = next.auto
      promptNameInput.value = promptName
      refreshPrompt()
      refreshFooter()
    },
  })
  async function choosePromptFile(): Promise<void> {
    const picked = await window.stewardx.dialog.chooseTextFile()
    if (picked === null) return
    if (picked === 'unreadable') {
      promptError = "Couldn't read that file as text."
      refreshPrompt()
      return
    }
    promptContents = picked.contents
    promptTextarea.value = promptContents
    const next = promptNameAfterFileLoad(picked.fileName, picked.contents)
    promptName = next.name
    promptAutoName = next.auto
    promptNameInput.value = promptName
    promptError = null
    refreshPrompt()
    refreshFooter()
  }
  const chooseFileButton = h(
    'button',
    { class: 'new-worktree-sheet__choose', type: 'button', onClick: () => void choosePromptFile() },
    'Choose File…',
  )
  const promptNameLabelEl = h('div', { class: 'new-worktree-sheet__hint' })
  const promptNameInput = h('input', {
    class: 'new-worktree-sheet__field',
    type: 'text',
    placeholder: 'Worktree name',
    onInput: (event: Event) => {
      promptName = (event.target as HTMLInputElement).value
      refreshPrompt()
      refreshFooter()
    },
  })
  function refreshPrompt(): void {
    promptNameLabelEl.textContent = worktreeNameLabel(promptName, usedNames)
    promptFileErrorEl.hidden = promptError === null
    promptFileErrorEl.textContent = promptError ?? ''
  }
  const promptTabEl = h(
    'div',
    { class: 'new-worktree-sheet__tab-content' },
    h('label', { class: 'new-worktree-sheet__label' }, 'Prompt'),
    promptTextarea,
    h('div', { class: 'new-worktree-sheet__prompt-actions' }, chooseFileButton, promptFileErrorEl),
    h('label', { class: 'new-worktree-sheet__label' }, 'Name'),
    promptNameInput,
    promptNameLabelEl,
    h('div', { class: 'new-worktree-sheet__hint' }, 'The prompt is pre-typed into Claude — press Enter to run it.'),
  )

  // ---- Existing tab ----

  const existingListEl = h('div', { class: 'new-worktree-sheet__existing-list' })

  function selectExisting(path: string): void {
    selectedExistingPath = path
    renderExisting()
    refreshFooter()
  }

  function renderExisting(): void {
    if (existingResult === null) {
      existingListEl.replaceChildren(h('div', { class: 'new-worktree-sheet__hint' }, 'Loading…'))
      return
    }
    if (existingResult.type === 'unavailable') {
      existingListEl.replaceChildren(
        h('div', { class: 'new-worktree-sheet__error' }, existingResult.message),
        h(
          'button',
          { class: 'new-worktree-sheet__retry', type: 'button', onClick: () => void loadExisting() },
          'Retry',
        ),
      )
      return
    }
    if (existingResult.worktrees.length === 0) {
      existingListEl.replaceChildren(
        h(
          'div',
          { class: 'new-worktree-sheet__hint' },
          `No worktree of ${options.parentName} is missing from the sidebar.`,
        ),
      )
      return
    }
    existingListEl.replaceChildren(
      ...existingResult.worktrees.map((worktree) => {
        const selected = worktree.path === selectedExistingPath
        return h(
          'div',
          {
            class: selected
              ? 'new-worktree-sheet__existing-row new-worktree-sheet__existing-row--selected'
              : 'new-worktree-sheet__existing-row',
            role: 'button',
            onClick: () => selectExisting(worktree.path),
          },
          h('div', { class: 'new-worktree-sheet__existing-branch' }, worktree.branch ?? 'detached HEAD'),
          h('div', { class: 'new-worktree-sheet__existing-path' }, worktree.path),
        )
      }),
    )
  }

  // No cached-null guard: a worktree made in a terminal while the sheet sat open must show up, so
  // every visit to this tab re-reads rather than reusing what a previous visit fetched.
  async function loadExisting(): Promise<void> {
    const generation = (existingGeneration += 1)
    existingResult = null
    selectedExistingPath = null
    renderExisting()
    refreshFooter()
    const result = await options.loadExistingWorktrees()
    if (generation !== existingGeneration) return
    existingResult = result
    renderExisting()
    refreshFooter()
  }

  const existingTabEl = h(
    'div',
    { class: 'new-worktree-sheet__tab-content' },
    existingListEl,
    h('div', { class: 'new-worktree-sheet__hint' }, 'Adds an existing worktree to the sidebar. Nothing is created or checked out.'),
  )

  // ---- Tab strip ----

  const tabButtons: Record<Tab, HTMLButtonElement> = {
    blank: h('button', { class: 'new-worktree-sheet__tab', type: 'button', onClick: () => setTab('blank') }, 'Blank'),
    existing: h(
      'button',
      { class: 'new-worktree-sheet__tab', type: 'button', onClick: () => setTab('existing') },
      'Existing',
    ),
    prompt: h('button', { class: 'new-worktree-sheet__tab', type: 'button', onClick: () => setTab('prompt') }, 'Prompt'),
  }
  const tabContents: Record<Tab, HTMLElement> = { blank: blankTabEl, existing: existingTabEl, prompt: promptTabEl }
  // Built from a list (§1) so a later phase adds a tab and its pane without touching `setTab` or the
  // create path — the Existing tab is the one condition today, gated here rather than at a call site.
  const tabs: Tab[] = options.isPlainWorktree ? ['blank', 'prompt'] : ['blank', 'existing', 'prompt']

  function setTab(next: Tab): void {
    tab = next
    for (const key of tabs) {
      tabButtons[key].classList.toggle('new-worktree-sheet__tab--active', key === tab)
      tabContents[key].hidden = key !== tab
    }
    if (tab === 'existing') void loadExisting()
    refreshFooter()
  }

  const tabsRowEl = h(
    'div',
    { class: 'new-worktree-sheet__tabs', role: 'tablist' },
    ...tabs.map((key) => tabButtons[key]),
  )
  const contentEl = h(
    'div',
    { class: 'new-worktree-sheet__content' },
    ...tabs.map((key) => tabContents[key]),
  )

  // ---- Create / Add ----

  function canCreate(): boolean {
    if (!folderIsValid()) return false
    if (tab === 'blank') return canUseWorktreeName(blankName, usedNames)
    if (tab === 'existing') return selectedExistingPath !== null
    return promptHasContents(promptContents) && canUseWorktreeName(promptName, usedNames)
  }

  function chosenSource(): NewWorktreeSource | null {
    if (tab === 'blank') {
      const trimmed = blankName.trim()
      return canUseWorktreeName(trimmed, usedNames) ? { kind: 'blank', name: trimmed } : null
    }
    if (tab === 'existing') {
      if (existingResult === null || existingResult.type !== 'worktrees') return null
      const worktree = existingResult.worktrees.find((candidate) => candidate.path === selectedExistingPath)
      return worktree === undefined ? null : { kind: 'existing', worktree }
    }
    const trimmed = promptName.trim()
    if (!promptHasContents(promptContents) || !canUseWorktreeName(trimmed, usedNames)) return null
    return { kind: 'prompt', name: trimmed, contents: promptContents }
  }

  function confirm(): void {
    if (!folderIsValid()) return
    const source = chosenSource()
    if (source === null) return
    options.onCreate(source, options.isPlainWorktree ? folder.trim() : '')
    close()
  }

  const confirmButton = h(
    'button',
    { class: 'new-worktree-sheet__confirm', type: 'button', onClick: confirm },
    'Create',
  )
  function refreshFooter(): void {
    confirmButton.textContent = tab === 'existing' ? 'Add' : 'Create'
    confirmButton.disabled = !canCreate()
  }
  const cancelButton = h('button', { class: 'new-worktree-sheet__cancel', type: 'button', onClick: () => close() }, 'Cancel')

  // ---- Shell ----

  const panelEl = h(
    'div',
    { class: 'new-worktree-sheet__panel', role: 'dialog', 'aria-label': 'New Worktree' },
    h(
      'div',
      { class: 'new-worktree-sheet__header' },
      h('div', { class: 'new-worktree-sheet__title' }, 'New Worktree'),
      h('div', { class: 'new-worktree-sheet__subtitle' }, `in ${options.parentName}`),
    ),
    options.isPlainWorktree ? folderRowEl : null,
    tabsRowEl,
    contentEl,
    h('div', { class: 'new-worktree-sheet__footer' }, cancelButton, confirmButton),
  )
  const el = h('div', { class: 'new-worktree-sheet' }, panelEl)
  // A backdrop click still closes for Blank and Existing, but not while the Prompt tab holds
  // typed or file-loaded text a stray click shouldn't throw away — Escape and Cancel still do.
  const close = mountOverlay(el, {
    boundary: panelEl,
    shouldCloseOnOutsideClick: () => !promptHasContents(promptContents),
  })

  setTab(tab)
  refreshBlank()
  refreshPrompt()
  refreshFolder()
  void options.loadUsedNames().then((names) => {
    usedNames = names
    refreshBlank()
    refreshPrompt()
    refreshFooter()
  })

  promptTextarea.focus()
  return close
}
