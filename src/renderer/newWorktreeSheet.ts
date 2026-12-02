import { h } from './dom.ts'
import { dragPanelByHeader } from './dragPanel.ts'
import type { IssuesSource } from './issuesPane.ts'
import { mountOverlay } from './overlay.ts'
import { remoteListMessage } from './remoteListPane.ts'
import { subpath } from '../shared/worktreeFlows.ts'
import type { NewWorktreeSource } from '../shared/worktreeFlows.ts'
import type { ExistingWorktreesResult } from '../shared/gitWorktree.ts'
import type { GitHubPullRequest } from '../shared/githubPullRequest.ts'
import type { LinearLookupResult } from '../shared/linearIssue.ts'
import { isValid as isValidLinearIssueID } from '../shared/linearIssueId.ts'
import type { LinearKeyStatus } from '../shared/linearKey.ts'
import type { RemoteIssue, RemoteListRead } from '../shared/remoteList.ts'
import {
  canUseWorktreeName,
  filterIssues,
  linearKeySaveOutcome,
  newWorktreeTabs,
  nextPromptName,
  nextSuggestedWorktreeName,
  promptHasContents,
  promptNameAfterFileLoad,
  resolvePullRequest,
  worktreeNameLabel,
  type LinearKeySaveOutcome,
  type NewWorktreeTab,
  type UsedNames,
} from '../shared/newWorktreeSheet.ts'

type Tab = NewWorktreeTab

/** `runPullRequestSearch`'s debounce: a burst of typing is one `gh` call. */
export const PULL_REQUEST_SEARCH_DEBOUNCE_MS = 300

/**
 * The New Worktree sheet (ported from `Steward/Views/NewWorktreeSheet.swift`): Blank, Existing,
 * Issue, Pull Request, Prompt and Linear. The sheet only *chooses* a source
 * and hands it to `onCreate`; its rules are the pure statics in `shared/newWorktreeSheet.ts`. Every
 * read is injected, so this module has no
 * direct dependency on git, `gh`, Fizzy or Linear and stays exercisable with fixtures. The Issue and
 * Pull Request tabs fetch for themselves and cache nothing past the sheet — the panes' cache is a
 * separate mechanism.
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
  /** Whether the Issue tab shows — already composed by the caller (`showsIssueTab`). */
  readonly showsIssues: boolean
  /** The workspace's issue source: the tab label, its states, the fetch (`null` for Fizzy with no
   *  board) and the fixed worktree name. */
  readonly issueSource: Pick<IssuesSource, 'presentation' | 'fetch' | 'worktreeName'>
  /** Pull requests on (filter not `none`). The sheet drops the tab for a plain worktree itself. */
  readonly showsPullRequests: boolean
  /** The workspace's pull requests under its own filter. */
  readonly loadPullRequests: () => Promise<RemoteListRead<GitHubPullRequest>>
  /** The server-side search across all authors, for a non-blank, trimmed query. */
  readonly searchPullRequests: (query: string) => Promise<RemoteListRead<GitHubPullRequest>>
  readonly linearKeyStatus: () => Promise<LinearKeyStatus>
  /** Whether the store now holds the key. */
  readonly saveLinearKey: (key: string) => Promise<boolean>
  /** `null` when the identifier was refused before any request. */
  readonly lookUpLinearIssue: (identifier: string) => Promise<LinearLookupResult | null>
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

  let issueResult: RemoteListRead<RemoteIssue> | null = null
  let issueSearch = ''
  let selectedIssueNumber: number | null = null

  let pullRequestResult: RemoteListRead<GitHubPullRequest> | null = null
  let pullRequestSearch = ''
  // The search results for the current query, `null` until one lands — kept apart from the default
  // list so clearing the box brings that list back.
  let pullRequestSearchResult: RemoteListRead<GitHubPullRequest> | null = null
  let pullRequestSearchQuery = ''
  let pullRequestSearchGeneration = 0
  let pullRequestSearchTimer: ReturnType<typeof setTimeout> | null = null
  let selectedPullRequestURL: string | null = null

  // Bumped by every tab switch and every Issue/Pull Request load, so a read landing for a tab the user
  // left is dropped and fetched again on the next visit.
  let loadGeneration = 0

  let linearKeyStatusValue: LinearKeyStatus | null = null
  let linearStatusGeneration = 0
  // Forces the key field back up over a readable key ("Change API key…"), so a revoked key is no dead end.
  let editingLinearKey = false
  let linearKeySaveError = false
  let linearSaving = false
  let linearIdentifier = ''
  let linearResult: LinearLookupResult | null = null
  let linearFetching = false

  // ---- Folder row (plain worktree only, but built either way — harmless when never appended) ----

  function folderIsValid(): boolean {
    return !options.isPlainWorktree || subpath(folder, options.parentPath, window.steward.home) !== null
  }

  const folderErrorEl = h(
    'div',
    { class: 'new-worktree-sheet__error', role: 'alert', hidden: true },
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
    const picked = await window.steward.dialog.chooseFolder(options.parentPath)
    if (picked === null) return
    const relative = subpath(picked, options.parentPath, window.steward.home)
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
    { class: 'new-worktree-sheet__folder-row', role: 'group', 'aria-label': 'Folder' },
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
    'aria-label': 'Name',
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
      'aria-label': 'Suggest another name',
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
    { class: 'new-worktree-sheet__tab-content', role: 'tabpanel', 'aria-label': 'Blank' },
    h('label', { class: 'new-worktree-sheet__label' }, 'Name'),
    h('div', { class: 'new-worktree-sheet__field-row' }, blankNameInput, suggestButton),
    blankLabelEl,
  )

  // ---- Prompt tab ----

  const promptFileErrorEl = h('div', { class: 'new-worktree-sheet__error', role: 'alert', hidden: true })
  const promptTextarea = h('textarea', {
    class: 'new-worktree-sheet__textarea',
    placeholder: 'Type or paste a prompt…',
    'aria-label': 'Prompt',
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
    const picked = await window.steward.dialog.chooseTextFile()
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
    'aria-label': 'Name',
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
    { class: 'new-worktree-sheet__tab-content', role: 'tabpanel', 'aria-label': 'Prompt' },
    h('label', { class: 'new-worktree-sheet__label' }, 'Prompt'),
    promptTextarea,
    h('div', { class: 'new-worktree-sheet__prompt-actions' }, chooseFileButton, promptFileErrorEl),
    h('label', { class: 'new-worktree-sheet__label' }, 'Name'),
    promptNameInput,
    promptNameLabelEl,
    h('div', { class: 'new-worktree-sheet__hint' }, 'Steward sends the prompt to Claude when the worktree opens.'),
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
        h('div', { class: 'new-worktree-sheet__error', role: 'alert' }, existingResult.message),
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
        const id = crypto.randomUUID()
        return h(
          'div',
          {
            class: selected
              ? 'new-worktree-sheet__existing-row new-worktree-sheet__existing-row--selected'
              : 'new-worktree-sheet__existing-row',
            role: 'button',
            'aria-labelledby': `${id}-branch`,
            'aria-describedby': `${id}-path`,
            onClick: () => selectExisting(worktree.path),
          },
          h('div', { class: 'new-worktree-sheet__existing-branch', id: `${id}-branch` }, worktree.branch ?? 'detached HEAD'),
          h('div', { class: 'new-worktree-sheet__existing-path', id: `${id}-path` }, worktree.path),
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
    { class: 'new-worktree-sheet__tab-content', role: 'tabpanel', 'aria-label': 'Existing' },
    existingListEl,
    h('div', { class: 'new-worktree-sheet__hint' }, 'Adds an existing worktree to the sidebar. Nothing is created or checked out.'),
  )

  // ---- Issue tab ----

  const issueTabEl = h('div', {
    class: 'new-worktree-sheet__tab-content',
    role: 'tabpanel',
    'aria-label': options.issueSource.presentation.title,
  })
  const issueListEl = h('div', { class: 'new-worktree-sheet__list', role: 'listbox' })
  const issueSearchInput = h('input', {
    class: 'new-worktree-sheet__field new-worktree-sheet__search',
    type: 'text',
    role: 'searchbox',
    placeholder: `Search ${options.issueSource.presentation.refreshNoun}`,
    onInput: (event: Event) => {
      issueSearch = (event.target as HTMLInputElement).value
      renderIssueList()
    },
  })

  async function loadIssues(): Promise<void> {
    const fetch = options.issueSource.fetch
    if (issueResult !== null || fetch === null) return
    const generation = (loadGeneration += 1)
    const result = await fetch()
    if (generation !== loadGeneration) return
    issueResult = result
    renderIssueTab()
  }

  function renderIssueTab(): void {
    const presentation = options.issueSource.presentation
    if (options.issueSource.fetch === null && presentation.unconfiguredState !== null) {
      issueTabEl.replaceChildren(remoteListMessage(presentation.unconfiguredState))
    } else if (issueResult === null) {
      issueTabEl.replaceChildren(loadingState())
    } else if (issueResult.status === 'unavailable') {
      issueTabEl.replaceChildren(
        unavailableState(presentation.unavailableIcon, presentation.unavailableTitle, issueResult.message, () => {
          issueResult = null
          renderIssueTab()
          void loadIssues()
        }),
      )
    } else if (issueResult.items.length === 0) {
      issueTabEl.replaceChildren(remoteListMessage(presentation.emptyState))
    } else {
      issueTabEl.replaceChildren(searchField(issueSearchInput), issueListEl)
      renderIssueList()
    }
    refreshFooter()
  }

  function renderIssueList(): void {
    if (issueResult === null || issueResult.status !== 'ok') return
    const filtered = filterIssues(issueResult.items, issueSearch)
    if (filtered.length === 0) {
      issueListEl.replaceChildren(noMatches(issueSearch))
      return
    }
    issueListEl.replaceChildren(
      ...filtered.map((issue) =>
        listRow(issue.number, issue.title, 'issues', 'open', issue.number === selectedIssueNumber, () => {
          selectedIssueNumber = issue.number
          renderIssueList()
          refreshFooter()
        }),
      ),
    )
  }

  function chosenIssue(): RemoteIssue | null {
    if (issueResult === null || issueResult.status !== 'ok' || selectedIssueNumber === null) return null
    return issueResult.items.find((issue) => issue.number === selectedIssueNumber) ?? null
  }

  // ---- Pull Request tab ----

  const pullRequestTabEl = h('div', { class: 'new-worktree-sheet__tab-content', role: 'tabpanel', 'aria-label': 'Pull Request' })
  const pullRequestResultsEl = h('div', { class: 'new-worktree-sheet__list', role: 'listbox' })
  const pullRequestSearchInput = h('input', {
    class: 'new-worktree-sheet__field new-worktree-sheet__search',
    type: 'text',
    role: 'searchbox',
    placeholder: 'Search all pull requests',
    onInput: (event: Event) => {
      pullRequestSearch = (event.target as HTMLInputElement).value
      pullRequestSearchChanged()
      renderPullRequestResults()
      refreshFooter()
    },
  })

  async function loadPullRequests(): Promise<void> {
    if (pullRequestResult !== null) return
    const generation = (loadGeneration += 1)
    const result = await options.loadPullRequests()
    if (generation !== loadGeneration) return
    pullRequestResult = result
    renderPullRequestTab()
  }

  // Keyed on the trimmed query: an edit that leaves it unchanged
  // re-runs nothing, and a newer query drops an older one's pending or in-flight search.
  function pullRequestSearchChanged(): void {
    const query = pullRequestSearch.trim()
    if (query === pullRequestSearchQuery) return
    pullRequestSearchQuery = query
    const generation = (pullRequestSearchGeneration += 1)
    if (pullRequestSearchTimer !== null) clearTimeout(pullRequestSearchTimer)
    pullRequestSearchTimer = null
    if (query === '') {
      pullRequestSearchResult = null
      return
    }
    pullRequestSearchTimer = setTimeout(() => {
      pullRequestSearchTimer = null
      pullRequestSearchResult = null
      renderPullRequestResults()
      refreshFooter()
      void options.searchPullRequests(query).then((result) => {
        if (generation !== pullRequestSearchGeneration) return
        pullRequestSearchResult = result
        renderPullRequestResults()
        refreshFooter()
      })
    }, PULL_REQUEST_SEARCH_DEBOUNCE_MS)
  }

  function renderPullRequestTab(): void {
    if (pullRequestResult === null) {
      pullRequestTabEl.replaceChildren(loadingState())
    } else if (pullRequestResult.status === 'unavailable') {
      // A failed first load is a repo or `gh` problem that search would hit too, so Retry, not a search box.
      pullRequestTabEl.replaceChildren(
        unavailableState('report', 'No Pull Requests', pullRequestResult.message, () => {
          pullRequestResult = null
          renderPullRequestTab()
          void loadPullRequests()
        }),
      )
    } else {
      pullRequestTabEl.replaceChildren(searchField(pullRequestSearchInput), pullRequestResultsEl)
      renderPullRequestResults()
    }
    refreshFooter()
  }

  function renderPullRequestResults(): void {
    if (pullRequestResult === null || pullRequestResult.status !== 'ok') return
    let shown: readonly GitHubPullRequest[]
    if (pullRequestSearch.trim() === '') {
      if (pullRequestResult.items.length === 0) {
        pullRequestResultsEl.replaceChildren(
          centeredHint('None of your pull requests are open here.\nSearch to find one to check out.'),
        )
        return
      }
      shown = pullRequestResult.items
    } else if (pullRequestSearchResult === null) {
      pullRequestResultsEl.replaceChildren(loadingState())
      return
    } else if (pullRequestSearchResult.status === 'unavailable') {
      pullRequestResultsEl.replaceChildren(
        h(
          'div',
          { class: 'new-worktree-sheet__centered new-worktree-sheet__search-error' },
          h('i', { class: 'codicon codicon-warning' }),
          ` ${pullRequestSearchResult.message}`,
        ),
      )
      return
    } else if (pullRequestSearchResult.items.length === 0) {
      pullRequestResultsEl.replaceChildren(noMatches(pullRequestSearch))
      return
    } else {
      shown = pullRequestSearchResult.items
    }
    pullRequestResultsEl.replaceChildren(
      ...shown.map((pullRequest) =>
        listRow(
          pullRequest.number,
          pullRequest.title,
          'git-branch',
          pullRequest.isDraft ? 'draft' : 'open',
          pullRequest.url === selectedPullRequestURL,
          () => {
            selectedPullRequestURL = pullRequest.url
            renderPullRequestResults()
            refreshFooter()
          },
        ),
      ),
    )
  }

  function chosenPullRequest(): GitHubPullRequest | null {
    return resolvePullRequest(selectedPullRequestURL, pullRequestSearch, pullRequestResult, pullRequestSearchResult)
  }

  // ---- Linear tab ----

  const linearTabEl = h('div', { class: 'new-worktree-sheet__tab-content', role: 'tabpanel', 'aria-label': 'Linear' })

  const linearKeyInput = h('input', {
    class: 'new-worktree-sheet__field',
    type: 'password',
    placeholder: 'lin_api_…',
    'aria-label': 'Linear API Key',
    onInput: () => {
      linearKeySaveError = false
      renderLinearKeyEntry()
    },
    onKeydown: (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Enter') void saveLinearKeyEntry()
    },
  })
  const linearDeniedEl = h(
    'div',
    { class: 'new-worktree-sheet__warning', role: 'alert' },
    h('i', { class: 'codicon codicon-lock' }),
    " macOS denied access to the stored Linear key. It's still saved, but this build can't decrypt it — re-enter it below to store it again for this build.",
  )
  const linearSaveErrorEl = h(
    'div',
    { class: 'new-worktree-sheet__warning', role: 'alert' },
    h('i', { class: 'codicon codicon-warning' }),
    " Couldn't save the key — macOS denied access to encryption, or the key file couldn't be written, so it wasn't stored. Try again.",
  )
  const linearKeyCancelButton = h(
    'button',
    { class: 'new-worktree-sheet__choose', type: 'button', onClick: () => cancelLinearKeyEdit() },
    'Cancel',
  )
  const linearSaveButton = h(
    'button',
    { class: 'new-worktree-sheet__choose', type: 'button', onClick: () => void saveLinearKeyEntry() },
    'Save Key',
  )
  const linearKeyEntryEl = h(
    'div',
    { class: 'new-worktree-sheet__tab-content' },
    linearDeniedEl,
    h('label', { class: 'new-worktree-sheet__label' }, 'Linear API Key'),
    linearKeyInput,
    linearSaveErrorEl,
    h(
      'div',
      { class: 'new-worktree-sheet__hint' },
      "A personal API key from Linear ▸ Settings ▸ Security & access ▸ Personal API keys. It's stored encrypted on this Mac, never in workspaces.json.",
    ),
    h('div', { class: 'new-worktree-sheet__field-row new-worktree-sheet__linear-actions' }, linearKeyCancelButton, linearSaveButton),
  )

  const linearIdentifierInput = h('input', {
    class: 'new-worktree-sheet__field',
    type: 'text',
    placeholder: 'ENG-123',
    'aria-label': 'Issue ID',
    onInput: (event: Event) => {
      linearIdentifier = (event.target as HTMLInputElement).value
      linearResult = null
      renderLinearLookup()
      refreshFooter()
    },
    onKeydown: (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Enter') void lookUpLinearIssue()
    },
  })
  const linearLookUpButton = h(
    'button',
    { class: 'new-worktree-sheet__choose', type: 'button', onClick: () => void lookUpLinearIssue() },
    'Look Up',
  )
  const linearStatusEl = h('div', { class: 'new-worktree-sheet__linear-status' })
  const linearLookupEl = h(
    'div',
    { class: 'new-worktree-sheet__tab-content' },
    h('label', { class: 'new-worktree-sheet__label' }, 'Issue ID'),
    h('div', { class: 'new-worktree-sheet__field-row' }, linearIdentifierInput, linearLookUpButton),
    linearStatusEl,
    h(
      'button',
      {
        class: 'new-worktree-sheet__link',
        type: 'button',
        onClick: () => {
          editingLinearKey = true
          linearKeyInput.value = ''
          renderLinearTab()
        },
      },
      'Change API key…',
    ),
  )

  function isEditingLinearKey(): boolean {
    return tab === 'linear' && linearKeyStatusValue === 'configured' && editingLinearKey
  }

  function cancelLinearKeyEdit(): void {
    editingLinearKey = false
    linearKeyInput.value = ''
    linearKeySaveError = false
    renderLinearTab()
  }

  // No auto-fetch — the lookup is on submit. Entering the tab re-reads the key's status and drops any
  // leftover key editing, so the view always starts from the status.
  async function enterLinearTab(): Promise<void> {
    editingLinearKey = false
    linearKeyInput.value = ''
    renderLinearTab()
    const generation = (linearStatusGeneration += 1)
    let status: LinearKeyStatus
    try {
      status = await options.linearKeyStatus()
    } catch {
      status = 'notConfigured'
    }
    if (generation !== linearStatusGeneration) return
    linearKeyStatusValue = status
    renderLinearTab()
  }

  function renderLinearTab(): void {
    if (linearKeyStatusValue === null) {
      linearTabEl.replaceChildren(loadingState())
    } else if (linearKeyStatusValue !== 'configured' || editingLinearKey) {
      linearTabEl.replaceChildren(linearKeyEntryEl)
      renderLinearKeyEntry()
    } else {
      linearTabEl.replaceChildren(linearLookupEl)
      renderLinearLookup()
    }
    refreshFooter()
  }

  function renderLinearKeyEntry(): void {
    linearDeniedEl.hidden = linearKeyStatusValue !== 'denied'
    linearSaveErrorEl.hidden = !linearKeySaveError
    linearKeyCancelButton.hidden = !editingLinearKey
    linearSaveButton.disabled = linearSaving || linearKeyInput.value.trim() === ''
  }

  // Only a confirmed store clears the field and leaves the entry view; a failed one keeps the text and
  // says so, rather than looking exactly like a success.
  async function saveLinearKeyEntry(): Promise<void> {
    if (linearSaving) return
    linearSaving = true
    renderLinearKeyEntry()
    let outcome: LinearKeySaveOutcome
    try {
      outcome = await linearKeySaveOutcome(linearKeyInput.value, options.saveLinearKey)
    } catch {
      outcome = 'failed'
    } finally {
      linearSaving = false
    }
    if (outcome === 'failed') {
      linearKeySaveError = true
    } else if (outcome === 'saved') {
      linearKeySaveError = false
      editingLinearKey = false
      linearKeyInput.value = ''
      const generation = (linearStatusGeneration += 1)
      const status = await options.linearKeyStatus().catch((): LinearKeyStatus => 'notConfigured')
      if (generation === linearStatusGeneration) linearKeyStatusValue = status
    }
    renderLinearTab()
  }

  function renderLinearLookup(): void {
    linearLookUpButton.disabled = !isValidLinearIssueID(linearIdentifier) || linearFetching
    if (linearFetching) {
      linearStatusEl.replaceChildren(h('div', { class: 'new-worktree-sheet__hint' }, 'Looking up…'))
    } else if (linearResult?.status === 'ok') {
      linearStatusEl.replaceChildren(
        h(
          'div',
          { class: 'new-worktree-sheet__linear-found' },
          h('i', { class: 'codicon codicon-pass new-worktree-sheet__row-icon--open' }),
          h(
            'div',
            {},
            h('div', { class: 'new-worktree-sheet__linear-title' }, linearResult.title),
            h('div', { class: 'new-worktree-sheet__hint' }, `Creates worktree ${linearResult.worktreeName}`),
          ),
        ),
      )
    } else if (linearResult?.status === 'unavailable') {
      linearStatusEl.replaceChildren(
        h('div', { class: 'new-worktree-sheet__warning', role: 'alert' }, h('i', { class: 'codicon codicon-warning' }), ` ${linearResult.message}`),
      )
    } else {
      linearStatusEl.replaceChildren(
        h('div', { class: 'new-worktree-sheet__hint' }, 'Enter a Linear issue ID (e.g. ENG-123) to create a worktree named after it.'),
      )
    }
  }

  // The field stays editable while a lookup runs, so a result is published only if the field still
  // holds the identifier it was for — a slower lookup must not enable Create for an issue typed away from.
  async function lookUpLinearIssue(): Promise<void> {
    const identifier = linearIdentifier.trim()
    if (!isValidLinearIssueID(identifier) || linearFetching) return
    linearFetching = true
    linearResult = null
    renderLinearLookup()
    refreshFooter()
    let result: LinearLookupResult | null = null
    try {
      result = await options.lookUpLinearIssue(identifier)
    } catch {
      result = null
    } finally {
      linearFetching = false
    }
    if (linearIdentifier.trim() === identifier) linearResult = result
    renderLinearLookup()
    refreshFooter()
  }

  // ---- Shared pieces ----

  function loadingState(): HTMLElement {
    return h('div', { class: 'new-worktree-sheet__hint' }, 'Loading…')
  }

  function unavailableState(icon: string, title: string, message: string, retry: () => void): HTMLElement {
    const state = remoteListMessage({ icon, title, message })
    state.append(h('button', { class: 'new-worktree-sheet__retry', type: 'button', onClick: retry }, 'Retry'))
    return state
  }

  function centeredHint(text: string): HTMLElement {
    return h('div', { class: 'new-worktree-sheet__centered new-worktree-sheet__hint' }, text)
  }

  function noMatches(search: string): HTMLElement {
    return centeredHint(`No matches for “${search}”`)
  }

  function searchField(input: HTMLInputElement): HTMLElement {
    return h('div', { class: 'new-worktree-sheet__search-row' }, h('i', { class: 'codicon codicon-search' }), input)
  }

  function listRow(number: number, title: string, icon: string, state: 'open' | 'draft', selected: boolean, select: () => void): HTMLElement {
    return h(
      'div',
      {
        class: selected
          ? 'new-worktree-sheet__list-row new-worktree-sheet__list-row--selected'
          : 'new-worktree-sheet__list-row',
        role: 'option',
        'aria-selected': selected ? 'true' : 'false',
        onClick: select,
      },
      h('i', { class: `codicon codicon-${icon} new-worktree-sheet__row-icon--${state}`, ...(state === 'draft' ? { role: 'img', 'aria-label': 'Draft' } : { 'aria-hidden': 'true' }) }),
      h('span', { class: 'new-worktree-sheet__row-number' }, `#${number}`),
      h('span', { class: 'new-worktree-sheet__row-title' }, title),
    )
  }

  // ---- Tab strip ----

  const tabButton = (key: Tab, label: string): HTMLButtonElement =>
    h('button', { class: 'new-worktree-sheet__tab', type: 'button', role: 'tab', onClick: () => setTab(key) }, label)
  const tabButtons: Record<Tab, HTMLButtonElement> = {
    blank: tabButton('blank', 'Blank'),
    existing: tabButton('existing', 'Existing'),
    issue: tabButton('issue', options.issueSource.presentation.title),
    pullRequest: tabButton('pullRequest', 'Pull Request'),
    prompt: tabButton('prompt', 'Prompt'),
    linear: tabButton('linear', 'Linear'),
  }
  const tabContents: Record<Tab, HTMLElement> = {
    blank: blankTabEl,
    existing: existingTabEl,
    issue: issueTabEl,
    pullRequest: pullRequestTabEl,
    prompt: promptTabEl,
    linear: linearTabEl,
  }
  const tabs = newWorktreeTabs(options.isPlainWorktree, options.showsIssues, options.showsPullRequests)

  function setTab(next: Tab): void {
    tab = next
    loadGeneration += 1
    for (const key of tabs) {
      tabButtons[key].classList.toggle('new-worktree-sheet__tab--active', key === tab)
      tabButtons[key].setAttribute('aria-selected', String(key === tab))
      tabContents[key].hidden = key !== tab
    }
    if (tab === 'existing') void loadExisting()
    if (tab === 'issue') {
      renderIssueTab()
      void loadIssues()
    }
    if (tab === 'pullRequest') {
      renderPullRequestTab()
      void loadPullRequests()
    }
    if (tab === 'linear') void enterLinearTab()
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
    if (tab === 'issue') return chosenIssue() !== null
    if (tab === 'pullRequest') return chosenPullRequest() !== null
    if (tab === 'linear') return linearResult?.status === 'ok'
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
    if (tab === 'issue') {
      const issue = chosenIssue()
      return issue === null ? null : { kind: 'issue', issue: { worktreeName: options.issueSource.worktreeName(issue) } }
    }
    if (tab === 'pullRequest') {
      const pullRequest = chosenPullRequest()
      return pullRequest === null
        ? null
        : { kind: 'pullRequest', pullRequest: { number: pullRequest.number, worktreeName: `pr-${pullRequest.number}` } }
    }
    if (tab === 'linear') {
      // A looked-up Linear issue takes the shared issue path, named by the lookup's derived name.
      return linearResult?.status === 'ok' ? { kind: 'issue', issue: { worktreeName: linearResult.worktreeName } } : null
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
    { class: 'panel-button panel-button--primary new-worktree-sheet__confirm', type: 'button', onClick: confirm },
    'Create',
  )
  function refreshFooter(): void {
    confirmButton.textContent = tab === 'existing' ? 'Add' : 'Create'
    confirmButton.disabled = !canCreate()
  }
  const cancelButton = h('button', { class: 'panel-button new-worktree-sheet__cancel', type: 'button', onClick: () => close() }, 'Cancel')

  // ---- Shell ----

  const headerEl = h(
    'div',
    { class: 'panel-drag-header' },
    h('div', { class: 'panel-drag-header__title' }, 'New Worktree'),
    h('div', { class: 'panel-drag-header__subtitle' }, `in ${options.parentName}`),
  )
  const panelEl = h(
    'div',
    { class: 'new-worktree-sheet__panel', role: 'dialog', 'aria-label': 'New Worktree' },
    headerEl,
    h('div', { class: 'panel-body' }, options.isPlainWorktree ? folderRowEl : null, tabsRowEl, contentEl),
    h('div', { class: 'panel-footer' }, cancelButton, confirmButton),
  )
  const el = h('div', { class: 'new-worktree-sheet' }, panelEl)
  // No disposer kept: the listeners live on the header, which goes with the sheet when it closes.
  dragPanelByHeader(panelEl, headerEl)
  // A backdrop click still closes for Blank and Existing, but not while the Prompt tab holds
  // typed or file-loaded text a stray click shouldn't throw away — Escape and Cancel still do.
  const close = mountOverlay(el, {
    boundary: panelEl,
    shouldCloseOnOutsideClick: () => !promptHasContents(promptContents),
    // While a stored key is being changed, Escape backs out of the key editor, not the whole sheet.
    shouldCloseOnEscape: () => {
      if (!isEditingLinearKey()) return true
      cancelLinearKeyEdit()
      return false
    },
    onClose: () => {
      if (pullRequestSearchTimer !== null) clearTimeout(pullRequestSearchTimer)
      pullRequestSearchGeneration += 1
    },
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
