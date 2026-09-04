import SwiftUI

/// The "New Worktree" sheet (f-104): one front door for creating a worktree from a chosen source —
/// a blank branch, an issue (GitHub/Fizzy, per the workspace's configured source), a pull request, or
/// a prompt typed in place or loaded from a file (f-120). The "+" button opens this sheet on the Prompt
/// tab by default (f-122); the old
/// silent random-name fast path now lives on ⇧-click of that button, which skips the sheet entirely.
/// The blank tab still offers a named blank worktree, and the other tabs surface sources that
/// previously lived only in the issues/PRs context menus.
///
/// The sheet only *chooses* a source and hands it back via `onCreate`; all git/agent work stays in
/// `WorkspaceListView`, which already owns the issue/PR/blank creation handlers. Data is fetched
/// through injected closures (`issueSource.fetch`, `fetchPullRequests`, `loadUsedNames`) so the sheet
/// has no direct dependency on the readers and its logic is exercisable in isolation.
struct NewWorktreeSheet: View {
    /// Which source tab is showing.
    enum Tab: Hashable { case blank, existing, issue, pullRequest, prompt, linear }

    /// The identity of the current load `.task`: the tab plus a retry nonce (f-183). Changing either
    /// re-runs the task under SwiftUI's cancellation, so Retry re-fetches through the same path the
    /// initial load takes.
    private struct LoadKey: Equatable {
        var tab: Tab
        var attempt: Int
    }

    /// The parent repo's display name, for the subtitle.
    let parentName: String
    /// The parent workspace's expanded path — what the Folder row's picker opens in and its typed paths
    /// resolve against. Only read for a plain worktree, which is the only kind that can choose a folder.
    let parentPath: String
    /// A generator-suggested, known-unused name to prefill the blank tab with (the old "+" default).
    let suggestedName: String
    /// Whether Create makes a "plain" worktree (f-189) — a parallel session sharing a non-git
    /// workspace's folder — rather than a branched git one (f-252). The sources mean the same thing
    /// either way; it changes the Blank tab's wording and drops the Pull Request tab, since there's no
    /// repo to check a PR out of.
    let isPlainWorktree: Bool
    /// The workspace's configured issue source (GitHub issues or Fizzy cards) — supplies the tab
    /// label, the fetch, and the "not configured" prompt (Fizzy with no board).
    let issueSource: IssuesView.Source
    /// Whether the workspace has its Issues pane enabled. When off, the Issue tab is omitted so the
    /// sheet doesn't fetch (or surface) issues the user has turned off — matching `issuesAndPRsPane`.
    let showsIssues: Bool
    /// Whether the workspace has pull requests enabled (filter isn't "none"). When off, the PR tab is
    /// omitted, mirroring the main UI's pane gating. `isPlainWorktree` omits it too — combined here
    /// rather than at the call site so the two can't be passed out of step.
    let showsPullRequests: Bool
    /// Fetches the repo's pull requests. Runs `gh`; may report `.unavailable` for a non-GitHub repo.
    let fetchPullRequests: () async -> GitHubPullRequestsResult
    /// Searches the repo's open pull requests for a query, across all authors (f-196) — used when the PR
    /// search box is non-empty so a PR can be found even under a `.mine` filter (whose default list only
    /// shows the user's own PRs). Runs `gh`; injected so the sheet stays reader-independent.
    let searchPullRequests: (String) async -> GitHubPullRequestsResult
    /// Loads the set of names already taken (worktree children, local branches, sibling folders) so
    /// the editable blank/prompt names can be validated for collisions. Async (one git call); until it
    /// resolves the sheet validates format only.
    let loadUsedNames: () async -> Set<String>
    /// Loads the repo's worktrees that exist on disk but have no sidebar row — the Existing tab's list.
    /// The caller runs `git worktree list` and drops the ones already added (see `unaddedWorktrees`), so
    /// the tab only ever offers worktrees that opening actually changes something for. `.unavailable`
    /// when git couldn't answer, which the tab shows with a Retry rather than as an empty list.
    let loadExistingWorktrees: () async -> ExistingWorktreesResult
    /// The stored Linear personal API key's readability (in the Keychain, see `LinearKeychain`) — the
    /// Linear tab (f-117) shows the issue-ID lookup when `.configured`, its key-entry prompt when
    /// `.notConfigured`, and a "macOS denied access" prompt when `.denied` (f-193). A closure (not a value)
    /// so it re-reads live after the tab saves a key.
    let linearKeyStatus: () -> LinearKeychain.Status
    /// Persist the Linear API key entered in the Linear tab (f-117). The caller writes it to the Keychain;
    /// a blank value clears it. Returns whether the store now holds the key — a failed write (e.g. macOS
    /// denying Keychain access, f-192) is surfaced to the user instead of silently pretending it worked.
    let saveLinearKey: (String) -> Bool
    /// Look up a Linear issue by identifier (f-117), resolving it to a source-agnostic `Issue` or a reason
    /// there's none. Runs Linear's API with the stored key; injected so the sheet has no direct reader
    /// dependency, mirroring `fetchPullRequests`.
    let fetchLinearIssue: (String) async -> LinearIssueResult
    /// Called with the chosen source and the Folder row's path when the user confirms (the folder is
    /// empty for a repo, whose worktrees git places itself). The caller creates the worktree.
    let onCreate: (NewWorktreeSource, String) -> Void

    @Environment(\.dismiss) private var dismiss

    // Prompt is the default source (f-122): a plain "+" click lands here, since the fast blank path
    // moved to ⇧-click of the "+" (which skips this sheet). The other tabs remain a segment away.
    @State private var tab: Tab = .prompt
    @State private var usedNames: Set<String> = []

    @State private var blankName: String

    // The Folder row (plain worktrees only): where under the parent the new worktree is rooted, as a
    // relative path — empty for the parent's own folder, which is what a plain worktree used to always
    // be. It applies to every tab, since where a worktree lives is orthogonal to what seeds it.
    @State private var folder = ""

    @State private var issueResult: IssuesResult?
    @State private var issueSearch = ""
    @State private var selectedIssueNumber: Int?

    @State private var pullRequestResult: GitHubPullRequestsResult?
    @State private var pullRequestSearch = ""
    @State private var selectedPullRequestURL: URL?
    // The server-side search results (f-196), shown while the search box is non-empty. nil means no
    // search has resolved yet for the current query — the results area shows a spinner. Kept distinct
    // from `pullRequestResult` (the default `.mine` list) so clearing the box restores that list.
    @State private var pullRequestSearchResult: GitHubPullRequestsResult?

    // The Existing tab's on-disk worktrees with no sidebar row, and the picked one's path. nil means the
    // load hasn't resolved yet (the tab shows a spinner); an empty `.worktrees` is the "all of them are
    // already open" empty state, and `.unavailable` is git failing to answer.
    @State private var existingResult: ExistingWorktreesResult?
    @State private var selectedExistingPath: String?

    // Bumped by Retry (f-183) to re-fire the load `.task` after a transient failure. Folded into the
    // task's id alongside `tab`, so a retry is just another load generation — fully cancellable on a tab
    // switch, exactly like the initial fetch, rather than a detached Task that outlives the tab.
    @State private var loadAttempt = 0

    // The Prompt tab (f-120) is one editable prompt: typed or pasted directly, or loaded from a file
    // (which fills the editor and names the worktree itself, f-240). `promptName` auto-derives from the
    // prompt's first line while it still equals `promptAutoName` — i.e. until the user edits the name,
    // after which their choice sticks.
    @State private var promptContents = ""
    @State private var promptName = ""
    @State private var promptAutoName = ""
    @State private var promptError: String?

    // Linear tab (f-117). `linearKeyStatusValue` mirrors the Keychain key's readability (configured /
    // notConfigured / denied, f-193), refreshed on entering the tab and after a save. `editingLinearKey`
    // forces the key field back up (the "Change API key…" path) even when a key is already stored, so a
    // revoked/mistyped key isn't a dead end.
    @State private var linearKeyStatusValue: LinearKeychain.Status = .notConfigured
    @State private var editingLinearKey = false
    @State private var linearKeyInput = ""
    // Set when a save fails (f-192): the Keychain write returned false, so the entered key wasn't stored.
    // The field keeps its text and this banner explains the failure, instead of clearing and looking saved.
    @State private var linearKeySaveError = false
    @State private var linearIdentifier = ""
    @State private var linearResult: LinearIssueResult?
    @State private var linearFetching = false

    init(
        parentName: String,
        parentPath: String,
        suggestedName: String,
        isPlainWorktree: Bool,
        issueSource: IssuesView.Source,
        showsIssues: Bool,
        showsPullRequests: Bool,
        fetchPullRequests: @escaping () async -> GitHubPullRequestsResult,
        searchPullRequests: @escaping (String) async -> GitHubPullRequestsResult,
        loadUsedNames: @escaping () async -> Set<String>,
        loadExistingWorktrees: @escaping () async -> ExistingWorktreesResult,
        linearKeyStatus: @escaping () -> LinearKeychain.Status,
        saveLinearKey: @escaping (String) -> Bool,
        fetchLinearIssue: @escaping (String) async -> LinearIssueResult,
        onCreate: @escaping (NewWorktreeSource, String) -> Void
    ) {
        self.parentName = parentName
        self.parentPath = parentPath
        self.suggestedName = suggestedName
        self.isPlainWorktree = isPlainWorktree
        self.issueSource = issueSource
        self.showsIssues = showsIssues
        self.showsPullRequests = showsPullRequests
        self.fetchPullRequests = fetchPullRequests
        self.searchPullRequests = searchPullRequests
        self.loadUsedNames = loadUsedNames
        self.loadExistingWorktrees = loadExistingWorktrees
        self.linearKeyStatus = linearKeyStatus
        self.saveLinearKey = saveLinearKey
        self.fetchLinearIssue = fetchLinearIssue
        self.onCreate = onCreate
        _blankName = State(initialValue: suggestedName)
        // Seed from the stored key's status so the Linear tab's first render shows the right view
        // (lookup vs key-entry) rather than flashing the key prompt for one frame before the tab's
        // `.task` refreshes it.
        _linearKeyStatusValue = State(initialValue: linearKeyStatus())
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            if isPlainWorktree { folderRow }
            Picker("Source", selection: $tab) {
                Text("Blank").tag(Tab.blank)
                // Opening a worktree that already exists needs a repo to list them from, so it goes
                // wherever the PR tab does — a plain worktree (f-252) has none.
                if !isPlainWorktree { Text("Existing").tag(Tab.existing) }
                if showsIssues { Text(issueSource.title).tag(Tab.issue) }
                if showsPullRequestTab { Text("Pull Request").tag(Tab.pullRequest) }
                Text("Prompt").tag(Tab.prompt)
                // Linear (f-117) is always available — it's a global personal source (its key lives in the
                // Keychain, not per-workspace config), like the Prompt tab, so it isn't gated by the
                // workspace's issue/PR toggles.
                Text("Linear").tag(Tab.linear)
            }
            .pickerStyle(.segmented)
            .labelsHidden()

            Divider()

            tabContent
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

            Divider()

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    // While the Linear key editor is open it shows its own cancel-role button (f-184);
                    // yield Escape to it so it backs out of key editing rather than ambiguously
                    // dismissing the whole sheet.
                    .keyboardShortcut(isEditingLinearKey ? nil : .cancelAction)
                // "Add" on the Existing tab: nothing is created there, the worktree is already on disk.
                Button(tab == .existing ? "Add" : "Create") { create() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!canCreate)
            }
        }
        .padding(16)
        // 600 (up from the pre-Existing 520, itself up from the pre-Linear 480) so the segmented picker
        // fits up to six segments (Blank / Existing / Issues|Cards / Pull Request / Prompt / Linear)
        // without truncating "Pull Request".
        // Taller when the Folder row is showing so it doesn't eat the tab content's height.
        .frame(width: 600, height: isPlainWorktree ? 500 : 460)
        .task { usedNames = await loadUsedNames() }
        .task(id: LoadKey(tab: tab, attempt: loadAttempt)) { await loadForCurrentTab() }
        // Server-side PR search (f-196), keyed on the trimmed query so each edit cancels the previous
        // task — a built-in debounce with the sleep below, and cancellation of any in-flight `gh` call.
        .task(id: pullRequestSearch.trimmingCharacters(in: .whitespaces)) { await runPullRequestSearch() }
    }

    /// Whether the Pull Request segment shows: the workspace has PRs enabled *and* there's a repo to
    /// check one out of — a plain worktree (f-252) shares a non-git folder, so the tab is dropped.
    static func showsPullRequestTab(showsPullRequests: Bool, isPlainWorktree: Bool) -> Bool {
        showsPullRequests && !isPlainWorktree
    }

    private var showsPullRequestTab: Bool {
        Self.showsPullRequestTab(showsPullRequests: showsPullRequests, isPlainWorktree: isPlainWorktree)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("New Worktree").font(.headline)
            Text("in \(parentName)").font(.subheadline).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var tabContent: some View {
        switch tab {
        case .blank: blankTab
        case .existing: existingTab
        case .issue: issueTab
        case .pullRequest: pullRequestTab
        case .prompt: promptTab
        case .linear: linearTab
        }
    }

    // MARK: - Folder

    /// Where the plain worktree is rooted, for a workspace whose projects live in sub-directories: the
    /// parent's own folder by default, or one inside it, picked or typed. Above the tabs because it
    /// applies to all of them — a folder-rooted worktree can still be seeded by a prompt or a card.
    ///
    /// A typed folder that doesn't exist yet is created on Create; only one that lands *outside* the
    /// parent is refused, and it's refused here (Create greys out) as well as in the coordinator.
    private var folderRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text("Folder").font(.subheadline).foregroundStyle(.secondary)
                TextField(parentName, text: $folder)
                    .textFieldStyle(.roundedBorder)
                Button("Choose…") { chooseFolder() }
                    .buttonStyle(.bordered)
            }
            if !folderIsValid {
                Label("That folder is outside \(parentName).", systemImage: "exclamationmark.triangle")
                    .font(.caption).foregroundStyle(.red)
            }
        }
    }

    private var folderIsValid: Bool {
        !isPlainWorktree || WorktreeCoordinator.subpath(folder, inside: parentPath) != nil
    }

    /// Pick the folder with a panel rooted in the parent. A pick outside it is kept verbatim so the
    /// row's own error explains the refusal, rather than silently discarding the choice.
    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: parentPath, isDirectory: true)
        panel.prompt = "Choose"
        panel.message = "Choose the folder in \(parentName) to work in."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let picked = WorktreeCoordinator.subpath(url.path, inside: parentPath)
        folder = picked ?? url.path
        // Name the worktree after the folder while the name is still the generator's suggestion — the
        // folder is what the user came to work on, and typing it twice is the common case.
        if let picked, !picked.isEmpty, blankName == suggestedName {
            blankName = url.lastPathComponent
        }
    }

    // MARK: - Blank

    private var blankTab: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Name").font(.subheadline).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                TextField("Worktree name", text: $blankName)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { if canCreate { create() } }
                // Suggest a fresh, known-unused name (f-121) — the prefilled one may be taken (or just
                // not to taste). Excludes the current name too, so a click always lands on a different
                // suggestion rather than possibly re-drawing the same word.
                Button {
                    blankName = Self.nextSuggestedName(excluding: usedNames, current: blankName)
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.bordered)
                .help("Suggest another name")
            }
            nameValidationLabel(for: blankName)
            Text(creationHint)
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    /// What Create will do, under the name field: a branch and worktree of its own for a repo, or — for a
    /// non-git workspace (f-252) — a plain worktree (f-189), which is only a second set of panes on the
    /// same folder, so the hint says so rather than promising a branch that never gets made.
    private var creationHint: String {
        isPlainWorktree
            ? "Creates a parallel session in \(plainWorktreeFolderHint) — its own terminal, files, and "
              + "Claude conversation. No branch, nothing copied on disk."
            : "Creates a new branch and worktree at \(suggestedContainerHint)."
    }

    private var suggestedContainerHint: String { "\(parentName)-worktrees/<name>" }

    /// The folder the hint names: the parent's own, or the Folder row's path under it. A folder that
    /// doesn't exist yet reads the same — Create makes it.
    private var plainWorktreeFolderHint: String {
        let trimmed = folder.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? "\(parentName)'s folder" : "\(parentName)/\(trimmed)"
    }

    private func nameValidationLabel(for name: String) -> some View {
        WorktreeNameValidationLabel(name: name, usedNames: usedNames)
    }

    // MARK: - Existing

    /// The worktrees git knows about that Steward doesn't: pick one and Create adopts it as a sidebar
    /// row. Nothing is created on disk, so there's no name to edit and no collision to validate — the
    /// folder is already there, under whatever name it was made with.
    @ViewBuilder
    private var existingTab: some View {
        switch existingResult {
        case nil:
            loadingState
        case .unavailable(let message):
            unavailableState("Couldn't List Worktrees", "exclamationmark.triangle", message) {
                existingResult = nil
                loadAttempt += 1
            }
        case .worktrees(let worktrees) where worktrees.isEmpty:
            // Deliberately not "every worktree already has a row": the common case is a repo with no
            // worktrees at all, and telling that user to look for rows they don't have is worse than
            // saying nothing. Telling the two apart would mean threading the unfiltered count through.
            emptyState(
                "No Worktrees to Open", "folder.badge.questionmark",
                "No worktree of \(parentName) is missing from the sidebar.")
        case .worktrees(let worktrees):
            VStack(alignment: .leading, spacing: 6) {
                List(worktrees, selection: $selectedExistingPath) { worktree in
                    HStack(spacing: 6) {
                        Image(systemName: "folder").foregroundStyle(.secondary).font(.caption)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 6) {
                                Text(worktree.name).fontWeight(.medium)
                                Text(worktree.branch ?? "detached HEAD")
                                    .lineLimit(1).foregroundStyle(.secondary)
                            }
                            // The folder name alone doesn't identify a worktree — two repos' worktrees
                            // can share it — and it's the only thing adopting one is chosen by, so the
                            // path is shown too (head-truncated: the tail end is what differs).
                            Text((worktree.path as NSString).abbreviatingWithTildeInPath)
                                .font(.caption).foregroundStyle(.tertiary)
                                .lineLimit(1).truncationMode(.head)
                        }
                    }
                }
                .listStyle(.bordered)
                Text("Adds an existing worktree to the sidebar. Nothing is created or checked out.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    // MARK: - Issue

    @ViewBuilder
    private var issueTab: some View {
        if issueSource.fetch == nil, let unconfigured = issueSource.unconfiguredState {
            emptyState(unconfigured.title, unconfigured.symbol, unconfigured.message)
        } else {
            switch issueResult {
            case nil:
                loadingState
            case .unavailable(let message):
                unavailableState(issueSource.unavailableTitle, issueSource.unavailableSymbol, message) {
                    issueResult = nil
                    loadAttempt += 1
                }
            case .issues(let issues):
                if issues.isEmpty {
                    emptyState(
                        issueSource.emptyState.title, issueSource.emptyState.symbol,
                        issueSource.emptyState.message)
                } else {
                    let filtered = Self.filterIssues(issues, search: issueSearch)
                    VStack(spacing: 6) {
                        searchField($issueSearch, placeholder: "Search \(issueSource.refreshNoun)")
                        if filtered.isEmpty {
                            noMatches(issueSearch)
                        } else {
                            List(filtered, selection: $selectedIssueNumber) { issue in
                                HStack(spacing: 6) {
                                    Image(systemName: "smallcircle.filled.circle")
                                        .foregroundStyle(.green).font(.caption)
                                    Text("#\(issue.number)").fontWeight(.medium)
                                    Text(issue.title).lineLimit(1).foregroundStyle(.secondary)
                                }
                                .tag(issue.number)
                            }
                            .listStyle(.bordered)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Pull Request

    @ViewBuilder
    private var pullRequestTab: some View {
        switch pullRequestResult {
        case nil:
            loadingState
        case .unavailable(let message):
            // A failed initial load is a repo/`gh` problem (not a GitHub repo, gh missing) — search
            // wouldn't work either, so offer Retry rather than a search box.
            unavailableState("No Pull Requests", "exclamationmark.bubble", message) {
                pullRequestResult = nil
                loadAttempt += 1
            }
        case .pullRequests(let mine):
            // The search box is always available now (f-196): even with no PRs of my own, I can search
            // across all authors. Empty box shows my default list; typing switches to server results.
            VStack(spacing: 6) {
                searchField($pullRequestSearch, placeholder: "Search all pull requests")
                pullRequestResults(mine: mine)
            }
        }
    }

    /// The PR list area below the search box (f-196). With an empty query it shows my default `.mine`
    /// list (or a hint when I have none); once I type, it shows the server-side search across all authors,
    /// with its own loading / no-matches / unavailable states.
    @ViewBuilder
    private func pullRequestResults(mine: [GitHubPullRequest]) -> some View {
        if pullRequestSearch.trimmingCharacters(in: .whitespaces).isEmpty {
            if mine.isEmpty {
                noPullRequestsHint
            } else {
                pullRequestList(mine)
            }
        } else {
            switch pullRequestSearchResult {
            case nil:
                loadingState
            case .unavailable(let message):
                errorHint(message)
            case .pullRequests(let found):
                if found.isEmpty {
                    noMatches(pullRequestSearch)
                } else {
                    pullRequestList(found)
                }
            }
        }
    }

    private func pullRequestList(_ prs: [GitHubPullRequest]) -> some View {
        List(prs, selection: $selectedPullRequestURL) { pr in
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.branch")
                    .foregroundStyle(pr.isDraft ? Color.secondary : Color.green).font(.caption)
                Text("#\(pr.number)").fontWeight(.medium)
                Text(pr.title).lineLimit(1).foregroundStyle(.secondary)
            }
            .tag(pr.url)
        }
        .listStyle(.bordered)
    }

    /// Shown when the `.mine` filter matches nothing and the search box is still empty — the empty list
    /// would otherwise read as broken. Points at the search box, which reaches every open PR.
    private var noPullRequestsHint: some View {
        VStack {
            Spacer()
            Text("None of your pull requests are open here.\nSearch to find one to check out.")
                .multilineTextAlignment(.center)
                .font(.callout).foregroundStyle(.secondary)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Prompt

    private var promptTab: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Prompt").font(.subheadline).foregroundStyle(.secondary)
            promptEditor
            HStack(spacing: 8) {
                Button("Choose File…") { choosePromptFile() }
                    .help("Load a file's contents into the prompt")
                if let promptError {
                    Label(promptError, systemImage: "exclamationmark.triangle")
                        .font(.caption).foregroundStyle(.orange)
                }
                Spacer()
            }
            Text("Name").font(.subheadline).foregroundStyle(.secondary)
            TextField("Worktree name", text: $promptName)
                .textFieldStyle(.roundedBorder)
            nameValidationLabel(for: promptName)
            Text("The prompt is pre-typed into Claude — press Enter to run it.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    /// The editable prompt box (the textarea, f-120). SwiftUI's `TextEditor` has no placeholder, so an
    /// overlaid hint shows while it's empty. Each edit re-derives the auto-name (in `promptContentsChanged`)
    /// so the worktree name tracks the first line as you type — until you edit the name yourself. Loading
    /// a file writes into this same `promptContents` but names the worktree itself (see `choosePromptFile`).
    private var promptEditor: some View {
        TextEditor(text: $promptContents)
            .font(.system(.body, design: .monospaced))
            .frame(minHeight: 120, maxHeight: .infinity)
            .overlay(alignment: .topLeading) {
                if promptContents.isEmpty {
                    Text("Type or paste a prompt…")
                        .font(.system(.body, design: .monospaced))
                        .foregroundStyle(.tertiary)
                        .padding(.top, 8).padding(.leading, 5)
                        .allowsHitTesting(false)
                }
            }
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color(nsColor: .separatorColor)))
            .onChange(of: promptContents) { _, _ in promptContentsChanged() }
    }

    // MARK: - Linear

    /// The Linear tab (f-117): the issue-ID lookup once a readable key is stored, otherwise the API-key
    /// prompt — which also carries a "macOS denied access" banner when the key is present but unreadable
    /// (f-193), or when the user chose to change it. Reuses the existing `.issue(Issue)` create path — a
    /// looked-up Linear issue is lifted to a source-agnostic `Issue`, so Create emits `.issue` like the
    /// GitHub/Fizzy tab.
    @ViewBuilder
    private var linearTab: some View {
        if linearKeyStatusValue != .configured || editingLinearKey {
            linearKeyEntry
        } else {
            linearLookup
        }
    }

    /// True exactly when the Linear key editor is showing its own cancel-role button — i.e. changing an
    /// already-stored, readable key. The footer Cancel yields Escape to it in that state (f-184).
    private var isEditingLinearKey: Bool {
        tab == .linear && linearKeyStatusValue == .configured && editingLinearKey
    }

    /// The API-key prompt: a secure field, a where-to-get-it hint, and Save. Shown until a readable key is
    /// stored, again whenever "Change API key…" is tapped (then a Cancel backs out to the lookup), and when
    /// a stored key is unreadable — where a banner explains the denial instead of implying no key (f-193).
    private var linearKeyEntry: some View {
        VStack(alignment: .leading, spacing: 8) {
            // A stored-but-unreadable key (e.g. the ACL-trusted bundle was rebuilt) is not a fresh install:
            // say so, rather than let the plain setup copy imply the key is missing. (`editingLinearKey`
            // only rides on a `.configured` key, so it can't coincide with `.denied` here.)
            if linearKeyStatusValue == .denied {
                Label(
                    "macOS denied access to the stored Linear key. It's still in your Keychain, but this build can't read it — re-enter it below to re-store it for this build.",
                    systemImage: "lock.trianglebadge.exclamationmark"
                )
                .font(.caption).foregroundStyle(.orange)
            }
            Text("Linear API Key").font(.subheadline).foregroundStyle(.secondary)
            SecureField("lin_api_…", text: $linearKeyInput)
                .textFieldStyle(.roundedBorder)
                .onSubmit(saveLinearKeyEntry)
                // Drop a stale "couldn't save" banner the moment the user changes the key to retry.
                .onChange(of: linearKeyInput) { _, _ in linearKeySaveError = false }
            // A failed write (f-192): macOS refused to store the key, so nothing was saved. Say so and keep
            // the typed text, rather than clear the field and bounce back to the setup prompt as if it took.
            if linearKeySaveError {
                Label(
                    "Couldn't save the key to your Keychain — macOS denied access, so it wasn't stored. Try again; if it keeps failing, delete the Steward Linear item in Keychain Access, then retry.",
                    systemImage: "exclamationmark.triangle"
                )
                .font(.caption).foregroundStyle(.orange)
            }
            Text("A personal API key from Linear ▸ Settings ▸ Security & access ▸ Personal API keys. It's stored in your macOS Keychain, never in the app's config.")
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                if editingLinearKey {
                    // Changing an existing readable key — allow backing out without clearing it.
                    Button("Cancel") {
                        editingLinearKey = false
                        linearKeyInput = ""
                        linearKeySaveError = false
                    }
                    .keyboardShortcut(.cancelAction)
                }
                Spacer()
                Button("Save Key", action: saveLinearKeyEntry)
                    .disabled(linearKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            Spacer()
        }
    }

    /// The issue-ID lookup: an identifier field + Look Up, the fetch status, and a persistent "Change API
    /// key…" escape hatch so a revoked/mistyped key is always recoverable (not a save-only dead end).
    private var linearLookup: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Issue ID").font(.subheadline).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                TextField("ENG-123", text: $linearIdentifier)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { Task { await lookUpLinearIssue() } }
                    .onChange(of: linearIdentifier) { _, _ in linearResult = nil }
                Button("Look Up") { Task { await lookUpLinearIssue() } }
                    .disabled(!LinearIssueID.isValid(linearIdentifier) || linearFetching)
            }
            linearStatus
            Spacer()
            Button("Change API key…") {
                editingLinearKey = true
                linearKeyInput = ""
            }
            .buttonStyle(.link)
            .font(.caption)
        }
    }

    /// The lookup status line: a spinner while fetching, the resolved issue's title + derived worktree
    /// name on a hit (Create is enabled then), the failure reason on a miss, or an idle hint.
    @ViewBuilder
    private var linearStatus: some View {
        if linearFetching {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Looking up…").font(.caption).foregroundStyle(.secondary)
            }
        } else if case .issue(let issue)? = linearResult {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text(issue.title).lineLimit(2)
                    Text("Creates worktree \(issue.worktreeName)")
                        .font(.caption).foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: "checkmark.circle").foregroundStyle(.green)
            }
            .font(.callout)
        } else if case .unavailable(let message)? = linearResult {
            Label(message, systemImage: "exclamationmark.triangle")
                .font(.caption).foregroundStyle(.orange)
        } else {
            Text("Enter a Linear issue ID (e.g. ENG-123) to create a worktree named after it.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    /// The outcome of trying to save the entered Linear key. Split out (with the save injected) so the
    /// keep-the-text-on-failure decision (f-192) is unit-testable without rendering the sheet or touching
    /// the real Keychain.
    enum LinearKeySaveOutcome: Equatable {
        /// The trimmed entry was blank — nothing attempted (the Save button also disables this case).
        case blank
        /// The Keychain now holds the key.
        case saved
        /// The write failed (e.g. macOS denied access) — the key was not stored.
        case failed
    }

    /// Trim the input and, unless it's blank, run the injected save. A blank entry is never handed to the
    /// Keychain, so it can't clear a stored key by accident; the Change-key field starts empty deliberately.
    static func linearKeySaveOutcome(input: String, save: (String) -> Bool) -> LinearKeySaveOutcome {
        let key = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return .blank }
        return save(key) ? .saved : .failed
    }

    /// Persist the typed key and drop back to the lookup — but only on a confirmed store. If the write
    /// fails (f-192), keep the entered text and raise a banner instead of clearing the field and returning
    /// to the setup prompt, which would look identical to a success.
    private func saveLinearKeyEntry() {
        switch Self.linearKeySaveOutcome(input: linearKeyInput, save: saveLinearKey) {
        case .blank:
            return
        case .failed:
            linearKeySaveError = true
        case .saved:
            linearKeySaveError = false
            linearKeyStatusValue = linearKeyStatus()
            editingLinearKey = false
            linearKeyInput = ""
        }
    }

    /// Fetch the entered identifier through the injected reader and publish the result — but only if the
    /// field still holds that identifier. The field stays editable during the fetch (just the Look Up
    /// button is disabled), so a slower earlier lookup must not overwrite a newer entry or, worse, enable
    /// Create for an issue the user has since typed away from. `linearFetching` gates re-entry, so at most
    /// one lookup is ever in flight.
    private func lookUpLinearIssue() async {
        let identifier = linearIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard LinearIssueID.isValid(identifier), !linearFetching else { return }
        linearFetching = true
        linearResult = nil
        let result = await fetchLinearIssue(identifier)
        linearFetching = false
        guard linearIdentifier.trimmingCharacters(in: .whitespacesAndNewlines) == identifier else { return }
        linearResult = result
    }

    // MARK: - Shared pieces

    private func searchField(_ text: Binding<String>, placeholder: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(placeholder, text: text).textFieldStyle(.plain)
        }
        .padding(6)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 6))
    }

    private var loadingState: some View {
        VStack { Spacer(); ProgressView().controlSize(.small); Spacer() }
            .frame(maxWidth: .infinity)
    }

    private func emptyState(_ title: String, _ symbol: String, _ message: String) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(message)
        }
    }

    /// The unavailable-error variant of `emptyState`, with a Retry button (f-183). A fetched-once result
    /// (`issueResult`/`pullRequestResult`) is cached for the sheet's lifetime, so a transient `gh`/network
    /// failure would otherwise pin the tab to its error until the sheet is reopened. Retry clears the cached
    /// result and bumps `loadAttempt` to re-fire the load `.task` — the caller's closure does both, keeping
    /// the reset tab-local.
    private func unavailableState(
        _ title: String, _ symbol: String, _ message: String, retry: @escaping () -> Void
    ) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(message)
        } actions: {
            Button("Retry", action: retry)
        }
    }

    /// A centered inline message for a failed PR search (f-196) — a rate limit or transient `gh` error
    /// while searching, distinct from the initial-load `unavailableState`. No Retry button: the search
    /// re-runs whenever the query *changes* (the `.task` is keyed on it), so editing the query recovers;
    /// the box also stays visible above this, and the empty box always falls back to the loaded `.mine`
    /// list.
    private func errorHint(_ message: String) -> some View {
        VStack {
            Spacer()
            Label(message, systemImage: "exclamationmark.triangle")
                .font(.callout).foregroundStyle(.secondary)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// Shown in place of an empty filtered list (f-184) so a search that excludes every row reads as
    /// intentional rather than a broken blank list; the search field above it stays visible to clear.
    private func noMatches(_ search: String) -> some View {
        VStack {
            Spacer()
            Text("No matches for “\(search)”")
                .font(.callout).foregroundStyle(.secondary)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Loading

    private func loadForCurrentTab() async {
        switch tab {
        case .issue:
            guard issueResult == nil, let fetch = issueSource.fetch else { return }
            let result = await fetch()
            // The CLI runner resumes even after the `.task(id:)` is cancelled by a fast tab switch;
            // don't publish a stale result for a tab we've left (matches IssuesView's guard).
            guard !Task.isCancelled else { return }
            issueResult = result
        case .existing:
            // Re-read on every visit (no `== nil` guard): unlike the network fetches this is a local git
            // call, and a worktree made in a terminal while the sheet sat open should show up.
            let result = await loadExistingWorktrees()
            guard !Task.isCancelled else { return }
            existingResult = result
        case .pullRequest:
            guard pullRequestResult == nil else { return }
            let result = await fetchPullRequests()
            guard !Task.isCancelled else { return }
            pullRequestResult = result
        case .linear:
            // No auto-fetch (the lookup is on-submit); just refresh the key's status, so a key saved on a
            // prior visit — or in another window — is reflected when the tab opens. Also clear any lingering
            // "change key" mode so re-entering the tab starts from the status-driven view (and never leaves
            // two Escape-bound Cancels live, f-184).
            linearKeyStatusValue = linearKeyStatus()
            editingLinearKey = false
            linearKeyInput = ""
        case .blank, .prompt:
            break
        }
    }

    /// Run the server-side PR search (f-196) for the current box contents, debounced. Driven by a
    /// `.task(id:)` keyed on the trimmed query, so a newer keystroke cancels this task — the sleep
    /// coalesces bursts of typing into one `gh` call, and the post-fetch cancellation check keeps a
    /// slower earlier search from overwriting a newer one's result. An empty query clears the results so
    /// the tab falls back to the default `.mine` list.
    private func runPullRequestSearch() async {
        let query = pullRequestSearch.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else {
            pullRequestSearchResult = nil
            return
        }
        // Debounce: a new edit changes the task id and cancels this sleep before the `gh` call fires.
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled else { return }
        // Past the debounce, a `gh` call is committed for this query — clear to the spinner while it runs.
        // Superseded keystrokes never reach here: they change the task id, cancelling this task mid-sleep.
        pullRequestSearchResult = nil
        let result = await searchPullRequests(query)
        guard !Task.isCancelled else { return }
        pullRequestSearchResult = result
    }

    /// Load a chosen file's contents into the prompt editor (f-120) and name the worktree after the
    /// file (f-240). The name is resolved here rather than left to the editor's `onChange`, which
    /// doesn't fire when the loaded text matches what's already in the box.
    private func choosePromptFile() {
        promptError = nil
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Choose"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let contents = try String(contentsOf: url, encoding: .utf8)
            let next = Self.promptNameAfterFileLoad(fileName: url.lastPathComponent, contents: contents)
            promptContents = contents
            promptName = next.name
            promptAutoName = next.auto
        } catch {
            promptError = "Couldn't read that file as text."
        }
    }

    /// React to any prompt edit — typed, pasted, or loaded from a file. A fresh edit invalidates a stale
    /// file-read error (the user has moved on to valid text), and re-derives the auto-name.
    private func promptContentsChanged() {
        promptError = nil
        let next = Self.nextPromptName(contents: promptContents, current: promptName, auto: promptAutoName)
        promptName = next.name
        promptAutoName = next.auto
    }

    // MARK: - Create

    /// The PR the selection resolves to, against the *currently displayed* list (f-196) — see
    /// `resolvePullRequest`. nil when nothing is selected or the selection isn't in the visible list.
    private var selectedPullRequest: GitHubPullRequest? {
        Self.resolvePullRequest(
            url: selectedPullRequestURL, search: pullRequestSearch,
            mine: pullRequestResult, found: pullRequestSearchResult)
    }

    /// The on-disk worktree the Existing tab's selection resolves to against the *currently listed* ones
    /// — nil when nothing is picked, or when a reload dropped the pick (it was added elsewhere).
    private var selectedExistingWorktree: ExistingWorktree? {
        guard case .worktrees(let worktrees)? = existingResult else { return nil }
        return worktrees.first { $0.path == selectedExistingPath }
    }

    private var canCreate: Bool {
        guard folderIsValid else { return false }
        switch tab {
        case .blank:
            return isNameCreatable(blankName)
        case .existing:
            return selectedExistingWorktree != nil
        case .issue:
            return selectedIssueNumber != nil
        case .pullRequest:
            // Resolvable, not merely selected: a PR picked from search results but no longer in the
            // known set (e.g. the box was cleared, dropping those results) can't create — so disable
            // Create rather than have it silently no-op in `chosenSource`.
            return selectedPullRequest != nil
        case .prompt:
            return promptHasContents && isNameCreatable(promptName)
        case .linear:
            // Enabled once a lookup resolved to an issue; the name is the issue's derived worktree name,
            // fixed like the issue/PR tabs (git handles any collision), so no name validation here.
            if case .issue? = linearResult { return true }
            return false
        }
    }

    /// Whether the prompt editor holds anything runnable — non-whitespace text (f-120). Gates Create on
    /// the Prompt tab, replacing the old "a file was chosen" check now that the prompt is typed in place.
    private var promptHasContents: Bool {
        !promptContents.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// A name can create a worktree when it's format-valid and not already taken. The taken check only
    /// applies once `usedNames` has loaded; before that, format validity is enough and git catches any
    /// race at creation.
    private func isNameCreatable(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        return WorktreeName.isValid(trimmed) && !usedNames.contains(trimmed)
    }

    private func create() {
        guard let source = chosenSource(), folderIsValid else { return }
        onCreate(source, isPlainWorktree ? folder : "")
        dismiss()
    }

    private func chosenSource() -> NewWorktreeSource? {
        switch tab {
        case .blank:
            let name = blankName.trimmingCharacters(in: .whitespaces)
            return isNameCreatable(name) ? .blank(name: name) : nil
        case .existing:
            guard let worktree = selectedExistingWorktree else { return nil }
            return .existing(worktree)
        case .issue:
            guard let number = selectedIssueNumber,
                  case .issues(let issues)? = issueResult,
                  let issue = issues.first(where: { $0.number == number }) else { return nil }
            return .issue(issue)
        case .pullRequest:
            guard let pr = selectedPullRequest else { return nil }
            return .pullRequest(pr)
        case .prompt:
            let name = promptName.trimmingCharacters(in: .whitespaces)
            guard promptHasContents, isNameCreatable(name) else { return nil }
            return .prompt(name: name, contents: promptContents)
        case .linear:
            // A looked-up Linear issue reuses the shared issue path (f-117): it's already a source-agnostic
            // `Issue`, so `.issue` drives `openIssueInWorktree` exactly like a GitHub issue or Fizzy card.
            guard case .issue(let issue)? = linearResult else { return nil }
            return .issue(issue)
        }
    }

    // MARK: - Pure helpers (unit-tested)

    /// The Existing tab's list: the listed worktrees minus the ones `addedPaths` already covers (every
    /// workspace's path, archived rows included — those come back through the archive modal, not here).
    /// Matched on `ExistingWorktree.comparisonKey`, so a repo reached through a symlink still recognises
    /// its own rows — which makes this one stat per row, not the pure string work its neighbours are. An
    /// `.unavailable` listing passes straight through — there's nothing to filter, and the failure is
    /// what the tab has to show.
    static func unaddedWorktrees(
        in result: ExistingWorktreesResult, addedPaths: [String]
    ) -> ExistingWorktreesResult {
        guard case .worktrees(let worktrees) = result else { return result }
        let added = Set(addedPaths.map { Workspace.pathKey($0) })
        return .worktrees(worktrees.filter { !added.contains($0.comparisonKey) })
    }

    /// The prompt tab's worktree name after a prompt-text change (f-120), applying the "auto until the
    /// user takes over" rule. While the field still equals the last value we auto-filled (`current ==
    /// auto` — including the initial empty/empty), both become the name derived from the new `contents`;
    /// once the user has edited the field (`current != auto`), their name is preserved untouched.
    /// Returns the `(name, auto)` pair to store back. Pure/static so the take-over rule is unit-testable
    /// without a view.
    static func nextPromptName(contents: String, current: String, auto: String)
        -> (name: String, auto: String) {
        guard current == auto else { return (current, auto) }
        let derived = WorktreeName.suggestedName(forPromptText: contents)
        return (derived, derived)
    }

    /// The prompt tab's `(name, auto)` pair after a file is loaded into the editor (f-240). Loading a file
    /// replaces the whole prompt, so it always renames — after the file's own name when that carries signal
    /// (a picked file names the change better than its first line does), otherwise after the loaded text.
    /// A file-derived name is stored as a take-over (`auto` empty, so it differs from the non-empty name),
    /// which is what carries it past the re-derivation the new text triggers; the fallback is literally
    /// that re-derivation. So the editor's `onChange` is a no-op on either result.
    static func promptNameAfterFileLoad(fileName: String, contents: String) -> (name: String, auto: String) {
        let fromFileName = WorktreeName.suggestedName(forFileName: fileName)
        guard fromFileName.isEmpty else { return (fromFileName, "") }
        return nextPromptName(contents: contents, current: "", auto: "")
    }

    /// A fresh worktree-name suggestion for the blank tab's refresh button (f-121): a generator pick that
    /// avoids everything already taken *and* the name currently in the field, so a click always yields a
    /// different, known-free name. `current` is trimmed and folded into the exclusion set; the generator's
    /// own fallback guarantees a usable result even when the whole pool is taken.
    static func nextSuggestedName(excluding used: Set<String>, current: String) -> String {
        var excluded = used
        let trimmed = current.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty { excluded.insert(trimmed) }
        return WorktreeNameGenerator.generate(excluding: excluded)
    }

    // MARK: - Pure filtering (unit-tested)

    /// The PR a selection URL resolves to, keyed to whichever list is *on screen* (f-196): the default
    /// `.mine` list while the search box is empty, otherwise the server search results. Resolving only
    /// against the visible list keeps Create in step with the selection — a `.mine` pick left behind when
    /// a search starts, or a search pick after the box is cleared, no longer resolves, so Create disables
    /// rather than silently creating a worktree for a PR that isn't shown. Pure/static so it's testable.
    static func resolvePullRequest(
        url: URL?, search: String,
        mine: GitHubPullRequestsResult?, found: GitHubPullRequestsResult?
    ) -> GitHubPullRequest? {
        guard let url else { return nil }
        let displayed = search.trimmingCharacters(in: .whitespaces).isEmpty ? mine : found
        guard case .pullRequests(let prs)? = displayed else { return nil }
        return prs.first { $0.url == url }
    }

    /// Issues matching `search`: case-insensitive substring over the number and title. Blank search
    /// returns all. Pure/static so the filter is testable without a view.
    static func filterIssues(_ issues: [Issue], search: String) -> [Issue] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        guard !query.isEmpty else { return issues }
        return issues.filter {
            "#\($0.number)".contains(query) || $0.title.lowercased().contains(query)
        }
    }

}
