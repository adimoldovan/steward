import SwiftUI

/// The "New Worktree" sheet (f-104): one front door for creating a worktree from a chosen source —
/// a blank branch, an issue (GitHub/Fizzy, per the workspace's configured source), a pull request, or
/// a prompt file. Replaces the old "+" button that silently created a random-named worktree; the
/// blank tab preserves that fast path (preselected, name prefilled, Enter creates) while the other
/// tabs surface sources that previously lived only in the issues/PRs context menus, plus the new
/// prompt path.
///
/// The sheet only *chooses* a source and hands it back via `onCreate`; all git/agent work stays in
/// `WorkspaceListView`, which already owns the issue/PR/blank creation handlers. Data is fetched
/// through injected closures (`issueSource.fetch`, `fetchPullRequests`, `loadUsedNames`) so the sheet
/// has no direct dependency on the readers and its logic is exercisable in isolation.
struct NewWorktreeSheet: View {
    /// Which source tab is showing.
    enum Tab: Hashable { case blank, issue, pullRequest, prompt }

    /// The parent repo's display name, for the subtitle.
    let parentName: String
    /// A generator-suggested, known-unused name to prefill the blank tab with (the old "+" default).
    let suggestedName: String
    /// The workspace's configured issue source (GitHub issues or Fizzy cards) — supplies the tab
    /// label, the fetch, and the "not configured" prompt (Fizzy with no board).
    let issueSource: IssuesView.Source
    /// Whether the workspace has its Issues pane enabled. When off, the Issue tab is omitted so the
    /// sheet doesn't fetch (or surface) issues the user has turned off — matching `issuesAndPRsPane`.
    let showsIssues: Bool
    /// Whether the workspace has pull requests enabled (filter isn't "none"). When off, the PR tab is
    /// omitted, mirroring the main UI's pane gating.
    let showsPullRequests: Bool
    /// Fetches the repo's pull requests. Runs `gh`; may report `.unavailable` for a non-GitHub repo.
    let fetchPullRequests: () async -> GitHubPullRequestsResult
    /// Loads the set of names already taken (worktree children, local branches, sibling folders) so
    /// the editable blank/prompt names can be validated for collisions. Async (one git call); until it
    /// resolves the sheet validates format only.
    let loadUsedNames: () async -> Set<String>
    /// Called with the chosen source when the user confirms. The caller creates the worktree.
    let onCreate: (NewWorktreeSource) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var tab: Tab = .blank
    @State private var usedNames: Set<String> = []

    @State private var blankName: String

    @State private var issueResult: IssuesResult?
    @State private var issueSearch = ""
    @State private var selectedIssueNumber: Int?

    @State private var pullRequestResult: GitHubPullRequestsResult?
    @State private var pullRequestSearch = ""
    @State private var selectedPullRequestURL: URL?

    @State private var promptFileURL: URL?
    @State private var promptContents = ""
    @State private var promptName = ""
    @State private var promptError: String?

    init(
        parentName: String,
        suggestedName: String,
        issueSource: IssuesView.Source,
        showsIssues: Bool,
        showsPullRequests: Bool,
        fetchPullRequests: @escaping () async -> GitHubPullRequestsResult,
        loadUsedNames: @escaping () async -> Set<String>,
        onCreate: @escaping (NewWorktreeSource) -> Void
    ) {
        self.parentName = parentName
        self.suggestedName = suggestedName
        self.issueSource = issueSource
        self.showsIssues = showsIssues
        self.showsPullRequests = showsPullRequests
        self.fetchPullRequests = fetchPullRequests
        self.loadUsedNames = loadUsedNames
        self.onCreate = onCreate
        _blankName = State(initialValue: suggestedName)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            Picker("Source", selection: $tab) {
                Text("Blank").tag(Tab.blank)
                if showsIssues { Text(issueSource.title).tag(Tab.issue) }
                if showsPullRequests { Text("Pull Request").tag(Tab.pullRequest) }
                Text("Prompt").tag(Tab.prompt)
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
                    .keyboardShortcut(.cancelAction)
                Button("Create") { create() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!canCreate)
            }
        }
        .padding(16)
        .frame(width: 480, height: 460)
        .task { usedNames = await loadUsedNames() }
        .task(id: tab) { await loadForCurrentTab() }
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
        case .issue: issueTab
        case .pullRequest: pullRequestTab
        case .prompt: promptTab
        }
    }

    // MARK: - Blank

    private var blankTab: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Name").font(.subheadline).foregroundStyle(.secondary)
            TextField("Worktree name", text: $blankName)
                .textFieldStyle(.roundedBorder)
                .onSubmit { if canCreate { create() } }
            nameValidationLabel(for: blankName)
            Text("Creates a new branch and worktree at \(suggestedContainerHint).")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private var suggestedContainerHint: String { "\(parentName)-worktrees/<name>" }

    @ViewBuilder
    private func nameValidationLabel(for name: String) -> some View {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            Text("Enter a name.").font(.caption).foregroundStyle(.secondary)
        } else if !WorktreeName.isValid(trimmed) {
            Label("Not a valid branch/folder name.", systemImage: "exclamationmark.triangle")
                .font(.caption).foregroundStyle(.orange)
        } else if usedNames.contains(trimmed) {
            Label("That name is already taken.", systemImage: "exclamationmark.triangle")
                .font(.caption).foregroundStyle(.orange)
        } else {
            Label("Available.", systemImage: "checkmark.circle").font(.caption).foregroundStyle(.green)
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
                emptyState(issueSource.unavailableTitle, issueSource.unavailableSymbol, message)
            case .issues(let issues):
                if issues.isEmpty {
                    emptyState(
                        issueSource.emptyState.title, issueSource.emptyState.symbol,
                        issueSource.emptyState.message)
                } else {
                    let filtered = Self.filterIssues(issues, search: issueSearch)
                    VStack(spacing: 6) {
                        searchField($issueSearch, placeholder: "Search \(issueSource.refreshNoun)")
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

    // MARK: - Pull Request

    @ViewBuilder
    private var pullRequestTab: some View {
        switch pullRequestResult {
        case nil:
            loadingState
        case .unavailable(let message):
            emptyState("No Pull Requests", "exclamationmark.bubble", message)
        case .pullRequests(let prs):
            if prs.isEmpty {
                emptyState(
                    "No Pull Requests", "checkmark.circle",
                    "This repository has no open pull requests to check out.")
            } else {
                let filtered = Self.filterPullRequests(prs, search: pullRequestSearch)
                VStack(spacing: 6) {
                    searchField($pullRequestSearch, placeholder: "Search pull requests")
                    List(filtered, selection: $selectedPullRequestURL) { pr in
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
            }
        }
    }

    // MARK: - Prompt

    private var promptTab: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Button("Choose File…") { choosePromptFile() }
                if let url = promptFileURL {
                    Text(url.lastPathComponent).lineLimit(1).truncationMode(.middle)
                        .foregroundStyle(.secondary)
                }
            }
            if let promptError {
                Label(promptError, systemImage: "exclamationmark.triangle")
                    .font(.caption).foregroundStyle(.orange)
            }
            if promptFileURL != nil {
                Text("Name").font(.subheadline).foregroundStyle(.secondary)
                TextField("Worktree name", text: $promptName)
                    .textFieldStyle(.roundedBorder)
                nameValidationLabel(for: promptName)
                Text("Prompt preview").font(.subheadline).foregroundStyle(.secondary)
                ScrollView {
                    Text(promptContents.isEmpty ? "(empty file)" : promptContents)
                        .font(.system(.caption, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(maxHeight: 140)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 6))
                Text("The prompt is placed in the worktree and pre-typed into Claude — press Enter to run it.")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                emptyState(
                    "Choose a Prompt File", "doc.text",
                    "Pick a file whose contents seed the new worktree's Claude agent.")
            }
        }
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
        case .pullRequest:
            guard pullRequestResult == nil else { return }
            let result = await fetchPullRequests()
            guard !Task.isCancelled else { return }
            pullRequestResult = result
        case .blank, .prompt:
            break
        }
    }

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
            promptFileURL = url
            promptContents = contents
            promptName = WorktreeName.suggestedName(forPromptFileNamed: url.lastPathComponent)
        } catch {
            promptFileURL = nil
            promptContents = ""
            promptError = "Couldn't read that file as text."
        }
    }

    // MARK: - Create

    private var canCreate: Bool {
        switch tab {
        case .blank:
            return isNameCreatable(blankName)
        case .issue:
            return selectedIssueNumber != nil
        case .pullRequest:
            return selectedPullRequestURL != nil
        case .prompt:
            return promptFileURL != nil && isNameCreatable(promptName)
        }
    }

    /// A name can create a worktree when it's format-valid and not already taken. The taken check only
    /// applies once `usedNames` has loaded; before that, format validity is enough and git catches any
    /// race at creation.
    private func isNameCreatable(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        return WorktreeName.isValid(trimmed) && !usedNames.contains(trimmed)
    }

    private func create() {
        guard let source = chosenSource() else { return }
        onCreate(source)
        dismiss()
    }

    private func chosenSource() -> NewWorktreeSource? {
        switch tab {
        case .blank:
            let name = blankName.trimmingCharacters(in: .whitespaces)
            return isNameCreatable(name) ? .blank(name: name) : nil
        case .issue:
            guard let number = selectedIssueNumber,
                  case .issues(let issues)? = issueResult,
                  let issue = issues.first(where: { $0.number == number }) else { return nil }
            return .issue(issue)
        case .pullRequest:
            guard let url = selectedPullRequestURL,
                  case .pullRequests(let prs)? = pullRequestResult,
                  let pr = prs.first(where: { $0.url == url }) else { return nil }
            return .pullRequest(pr)
        case .prompt:
            let name = promptName.trimmingCharacters(in: .whitespaces)
            guard promptFileURL != nil, isNameCreatable(name) else { return nil }
            return .prompt(name: name, contents: promptContents)
        }
    }

    // MARK: - Pure filtering (unit-tested)

    /// Issues matching `search`: case-insensitive substring over the number and title. Blank search
    /// returns all. Pure/static so the filter is testable without a view.
    static func filterIssues(_ issues: [Issue], search: String) -> [Issue] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        guard !query.isEmpty else { return issues }
        return issues.filter {
            "#\($0.number)".contains(query) || $0.title.lowercased().contains(query)
        }
    }

    /// Pull requests matching `search`: case-insensitive substring over the number and title. Blank
    /// search returns all. Pure/static so the filter is testable without a view.
    static func filterPullRequests(_ prs: [GitHubPullRequest], search: String) -> [GitHubPullRequest] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        guard !query.isEmpty else { return prs }
        return prs.filter {
            "#\($0.number)".contains(query) || $0.title.lowercased().contains(query)
        }
    }
}
