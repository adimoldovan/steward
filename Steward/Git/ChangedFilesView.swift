import SwiftUI

/// The git changed-files pane (#28): the bottom half of the workspace's left column, below the file
/// browser. Lists everything `git status` reports as changed under the workspace, split into two
/// sections — **Staged** and **Unstaged** — mirroring git's own grouping. A single click on a row
/// opens that file's **diff** in the viewer's preview tab via `onOpenDiff`; a right-click "Open
/// Source" (#111) opens the file itself via `onOpenSource`, the same gesture the file browser uses.
///
/// Refreshes off the same `FileSystemWatcher` token the browser rebuilds on (`changeToken`). Since
/// the watcher observes the whole workspace subtree — including `.git/` — staging or unstaging in a
/// terminal (which rewrites `.git/index`) bumps the token and re-reads status here automatically,
/// with no git-specific watching of its own.
struct ChangedFilesView: View {
    /// Workspace root. Expect an already-`~`-expanded file URL (see `Workspace.expandedPath`).
    let root: URL

    /// Single click on a row: open that file's **diff** in the viewer's preview tab (#37) — the
    /// staged diff for a staged row, the working-tree diff for an unstaged one. A no-op only for
    /// entries with no viewable diff (untracked directories, non-UTF-8 paths) — those rows don't fire
    /// it. A deleted file's diff *does* open (f-175), even though its source can't (see `onOpenSource`).
    let onOpenDiff: (DiffSource) -> Void

    /// Right-click "Open Source" on a row (#111): open that file itself — the working-tree source, not
    /// its diff — in the viewer's preview tab, the file browser's single-click gesture. Offered only for
    /// openable rows (`GitFileStatus.isOpenable`), so a deleted file or untracked-directory entry never
    /// fires it.
    let onOpenSource: (URL) -> Void

    /// The `FileSystemWatcher`'s change counter (#11). Each advance re-reads `git status`, so the
    /// pane tracks edits, creations, deletions, and index changes (staging) as they happen.
    let changeToken: Int

    /// The latest status read. Starts as "not a repository" and is replaced once the first read
    /// completes (tracked by `loaded`, so the first frame shows nothing rather than a wrong state).
    @State private var result: GitStatusResult = .notARepository
    @State private var loaded = false

    /// Cached repo root, once discovered (#35). A workspace's repo root is constant for this view's
    /// lifetime, so after the first read finds it we pass it back to the reader to skip the
    /// `rev-parse --show-toplevel` spawn and re-run only `git status`. Stays `nil` while the
    /// workspace isn't a repository, so a later `git init` is still picked up by a full read.
    @State private var repositoryRoot: URL?

    /// The file awaiting a discard confirmation (#64). Set when the user picks "Discard Changes…" from
    /// a row's context menu; drives the confirmation alert. Discard is destructive (and, for an
    /// untracked or newly-added file, an irreversible delete), so it's confirmed rather than run on
    /// the click, unlike the reversible stage/unstage.
    @State private var pendingDiscard: PendingDiscard?

    /// The message from a failed stage/unstage/discard (#64), surfaced in an alert rather than failing
    /// silently — mirroring the file browser's operation-error alert.
    @State private var actionError: String?

    /// Bumped after a successful stage/unstage/discard to force an immediate status re-read (#64). The
    /// FSEvents watcher already re-reads when `.git/index` or the working tree changes, but that misses
    /// the case where the repository's `.git` sits above the watched workspace subtree, so a nudge here
    /// keeps the pane in sync regardless of where the repo root is.
    @State private var actionRefresh = 0

    /// The still-running git action, if any (#64). Each new action chains behind it so writes run one
    /// at a time — two run concurrently would contend for `.git/index.lock` and fail the loser with a
    /// spurious lock error.
    @State private var actionChain: Task<Void, Never>?

    /// Whether a branch-header network action (fetch/pull/push) is running (f-176). Drives a spinner in
    /// place of the ahead/behind badges and disables the header menu while one is in flight, so these
    /// slow, network-bound actions give feedback and can't be re-triggered mid-run. The instant
    /// row actions (stage/unstage/discard) don't set it.
    @State private var branchActionInFlight = false

    /// Whether the Staged / Unstaged groups are expanded (#112). Session-local: a group collapsed here
    /// stays collapsed while the workspace is open (this view is stable per workspace; only the inner
    /// `List` is rebuilt as the tree changes), but resets to expanded on app restart. Both default to
    /// expanded so the change set is visible without a click.
    @State private var stagedExpanded = true
    @State private var unstagedExpanded = true

    var body: some View {
        VStack(spacing: 0) {
            // A branch header (#74) sits above the change list whenever the branch is known — so it's
            // shown in the clean-tree state too, and hidden for a non-repo or an unreadable status
            // (where guessing "detached" would be wrong).
            if loaded, let branchLabel {
                branchHeader(branchLabel)
                Divider()
            }
            // Force the body region to fill the space beneath the branch header so the header stays
            // pinned at the top. The pane host (`SplitView`, `sizingOptions = []`) gives the root its
            // full bounds, but the empty `ContentUnavailableView` doesn't stretch on its own, so without
            // this the whole stack shrinks to fit and the header floats.
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // Host the action alerts (#64) on the always-present body rather than the `List`, which
                // is torn down the moment the tree goes clean (e.g. a commit in the terminal) — that
                // would abruptly dismiss an open confirm/error alert if it hung off the list.
                .alert(
                    "Discard changes to “\(pendingDiscard?.status.displayName ?? "")”?",
                    isPresented: $pendingDiscard.isPresent(),
                    presenting: pendingDiscard
                ) { pending in
                    Button("Discard", role: .destructive) { confirmDiscard(pending) }
                    Button("Cancel", role: .cancel) {}
                } message: { pending in
                    Text(discardMessage(for: pending))
                }
                // Any stage/unstage/discard failure surfaces here rather than failing silently. Hosted
                // on its own zero-size background view rather than stacked as a second `.alert` on the
                // same host: two `.alert(isPresented:)` on one view can suppress each other in SwiftUI,
                // so the discard-confirm alert above and this error alert get separate hosts (mirrors
                // the sidebar pattern in `WorkspaceListView`). It's usually fine here — a discard
                // dismisses its confirm before any failure sets `actionError` — but a discard failure
                // coinciding with a pending confirm could otherwise silently drop one alert.
                .background {
                    Color.clear
                        .alert(
                            "Operation Failed",
                            isPresented: $actionError.isPresent(),
                            presenting: actionError
                        ) { _ in
                            Button("OK", role: .cancel) {}
                        } message: { message in
                            Text(message)
                        }
                }
        }
        // Re-read on first appearance and whenever the watcher reports a change. Keyed on the root
        // too (belt-and-suspenders: the parent already rebuilds this view per workspace via `.id`).
        .task(id: RefreshKey(rootPath: root.path, token: changeToken, action: actionRefresh)) {
            // Debounce on top of the FSEvents window (#35): a burst of change tokens (a terminal git
            // op or a bulk write churning `.git/`) cancels this task and restarts it per token, so
            // the sleep only completes once the tree goes quiet — collapsing the burst into one read.
            // Skip the wait on the first load so the pane fills promptly.
            if loaded {
                do {
                    try await Task.sleep(for: .milliseconds(150))
                } catch {
                    return // superseded by a newer token before the window elapsed
                }
            }
            // Reuse the cached repo root once known to skip the `rev-parse` spawn (#35).
            let read = await GitStatusReader.read(workspaceRoot: root, knownRepositoryRoot: repositoryRoot)
            // A new change token cancels this task and starts a fresh read; bail before assigning so
            // a slower, now-superseded read can't overwrite the newer result with staler status. The
            // superseded read's git process is also signalled to terminate (see `GitProcess`).
            guard !Task.isCancelled else { return }
            // Cache the root for subsequent reads. Nil while not-a-repository, so a `git init` is
            // still detected by the next full read.
            repositoryRoot = read.repositoryRoot
            result = read
            loaded = true
        }
    }

    /// The pane's main area beneath the branch header: the loading frame, an empty state, or the list.
    @ViewBuilder
    private var content: some View {
        if !loaded {
            // The single frame before the first read completes.
            Color.clear
        } else if !result.isRepository {
            ContentUnavailableView(
                "Not a Git Repository",
                systemImage: "folder.badge.questionmark",
                description: Text("This workspace isn't inside a git repository.")
            )
        } else if result.statusUnreadable {
            // The repo exists but `git status` failed (#167). Show a neutral unavailable state rather
            // than the clean-tree checkmark, which would be a false all-clear on an error path.
            ContentUnavailableView(
                "Status Unavailable",
                systemImage: "exclamationmark.triangle",
                description: Text("Steward couldn't read this repository's git status.")
            )
        } else if result.isEmpty {
            ContentUnavailableView(
                "No Changes",
                systemImage: "checkmark.circle",
                description: Text("The working tree is clean.")
            )
        } else if let repositoryRoot = result.repositoryRoot {
            list(repositoryRoot: repositoryRoot)
        }
    }

    /// The header bar naming the checked-out branch (#74). Uses the app's git-branch glyph
    /// (`arrow.triangle.branch`, as in the workspace sidebar) and the `.bar` background of the
    /// terminal-pane headers so the pane reads as a titled panel. When the branch is ahead of its
    /// upstream, a trailing badge shows the count of un-pushed commits (#81); when it's behind, a
    /// second badge shows the count of commits available to pull (#65). A right-click menu offers
    /// Fetch / Pull / Push (f-176) — see `BranchHeaderContextMenu`.
    private func branchHeader(_ label: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(label)
                .font(.callout.weight(.semibold))
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 0)
            // A running fetch/pull/push shows a spinner where the counts sit; otherwise the badges.
            if branchActionInFlight {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityIdentifier("changed-files-branch-progress")
            } else {
                if result.aheadCount > 0 {
                    unpushedBadge(result.aheadCount)
                }
                if result.behindCount > 0 {
                    unpulledBadge(result.behindCount)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
        .help(headerHelp(label))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(headerHelp(label))
        .accessibilityIdentifier("changed-files-branch")
        // Fetch / Pull / Push on right-click, only for a named branch — pushing or pulling a
        // "current branch" is meaningless on a detached HEAD (f-176). Disabled while one runs.
        .modifier(BranchHeaderContextMenu(
            enabled: isNamedBranch,
            inFlight: branchActionInFlight,
            onFetch: {
                perform(tracksProgress: true) { await GitSyncService.fetch(in: $0, attributedTo: root) }
            },
            onPull: {
                perform(tracksProgress: true) { await GitSyncService.pull(in: $0, attributedTo: root) }
            },
            onPush: {
                perform(tracksProgress: true) { await GitSyncService.push(in: $0, attributedTo: root) }
            }))
    }

    /// A pill showing how many local commits haven't been pushed to the upstream (#81): an up-arrow
    /// glyph and the count, tinted like the "added" change badge so it reads as pending outbound work.
    private func unpushedBadge(_ count: Int) -> some View {
        HStack(spacing: 2) {
            Image(systemName: "arrow.up")
            Text("\(count)")
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(.green)
        .accessibilityIdentifier("changed-files-unpushed")
    }

    /// A pill showing how many upstream commits can be pulled into the branch (#65): a down-arrow glyph
    /// and the count, tinted blue so it reads as pending inbound work — distinct from the green
    /// un-pushed (outbound) badge beside it.
    private func unpulledBadge(_ count: Int) -> some View {
        HStack(spacing: 2) {
            Image(systemName: "arrow.down")
            Text("\(count)")
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(.blue)
        .accessibilityIdentifier("changed-files-unpulled")
    }

    /// The header's tooltip and accessibility label, appending the un-pushed and/or pullable counts so
    /// each badge's meaning is spoken/hovered, not just shown. Reads as e.g. "Current branch: main —
    /// 2 un-pushed commits, 3 to pull" when both apply.
    private func headerHelp(_ label: String) -> String {
        var parts: [String] = []
        if result.aheadCount > 0 {
            let commits = result.aheadCount == 1 ? "commit" : "commits"
            parts.append("\(result.aheadCount) un-pushed \(commits)")
        }
        if result.behindCount > 0 {
            parts.append("\(result.behindCount) to pull")
        }
        guard !parts.isEmpty else { return "Current branch: \(label)" }
        return "Current branch: \(label) — \(parts.joined(separator: ", "))"
    }

    /// The header's text, or `nil` to hide the header. A named branch shows its name; a detached HEAD
    /// shows "detached HEAD"; an unknown branch (non-repo or unreadable status) shows no header, so a
    /// transient read failure never masquerades as a real state.
    private var branchLabel: String? {
        switch result.branch {
        case .named(let name): return name
        case .detached: return "detached HEAD"
        case .unknown: return nil
        }
    }

    /// Whether HEAD is on a named branch — the gate for the header's Fetch/Pull/Push menu (f-176).
    /// Fetch works fine on a detached HEAD, but pull/push of the "current branch" don't, so the menu
    /// is offered only here rather than splitting it per-item.
    private var isNamedBranch: Bool {
        if case .named = result.branch { return true }
        return false
    }

    /// The two-section list. A section is shown only when it has entries, so a fully-staged or
    /// fully-unstaged change set doesn't leave an empty header behind. Each group is collapsible
    /// (#112): its rows are shown only while its `…Expanded` flag is set, and the flag is toggled by
    /// the group's own tappable header (see `sectionHeader`).
    ///
    /// The disclosure is driven by us rather than a native `Section(isExpanded:)` for two reasons.
    /// First, a native sidebar chevron only appears on hover and only toggles from the chevron itself
    /// — the header wanted an always-visible arrow and a full-width click target. Second, a `.badge`
    /// on a collapsible sidebar `Section` forces it to render **collapsed** and breaks its disclosure
    /// outright (verified on macOS 26), which is exactly the bug this pane hit. So the sections here
    /// are plain (non-`isExpanded`) `Section`s whose rows we include conditionally, with the chevron
    /// and count both living in our own header view.
    private func list(repositoryRoot: URL) -> some View {
        List {
            if !result.staged.isEmpty {
                Section {
                    if stagedExpanded {
                        ForEach(result.staged) { status in
                            ChangedFileRow(
                                status: status, staged: true, repositoryRoot: repositoryRoot,
                                onOpenDiff: onOpenDiff,
                                onAction: { handle($0, on: status, staged: true) })
                        }
                    }
                } header: {
                    sectionHeader("Staged", count: result.staged.count, expanded: $stagedExpanded)
                }
            }
            if !result.unstaged.isEmpty {
                Section {
                    if unstagedExpanded {
                        ForEach(result.unstaged) { status in
                            ChangedFileRow(
                                status: status, staged: false, repositoryRoot: repositoryRoot,
                                onOpenDiff: onOpenDiff,
                                onAction: { handle($0, on: status, staged: false) })
                        }
                    }
                } header: {
                    sectionHeader("Unstaged", count: result.unstaged.count, expanded: $unstagedExpanded)
                }
            }
        }
        .listStyle(.sidebar)
    }

    /// A group's tappable header: a disclosure chevron (rotated to point down when expanded) and the
    /// title with its file count in parentheses, e.g. "Unstaged (3)". The whole header is a
    /// rectangular tap target toggling `expanded` — which `list` reads to show or hide the group's
    /// rows — handled with `.contentShape` + `.onTapGesture` to match `ChangedFileRow`'s own tap
    /// handling (and to sidestep the unreliable delivery of taps to a `Button` inside a sidebar
    /// section header). The count lives in the title rather than a `.badge`, which breaks a collapsible
    /// sidebar section's disclosure (see `list`); the accessibility label restates it as "N files" and
    /// an explicit `.isButton` trait plus `.accessibilityAction` keep it operable by VoiceOver.
    private func sectionHeader(_ title: String, count: Int, expanded: Binding<Bool>) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .rotationEffect(.degrees(expanded.wrappedValue ? 90 : 0))
            Text("\(title) (\(count))")
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture { toggleSection(expanded) }
        .help(expanded.wrappedValue ? "Collapse \(title)" : "Expand \(title)")
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("changed-files-section-\(title.lowercased())")
        .accessibilityLabel("\(title), \(count) \(count == 1 ? "file" : "files")")
        .accessibilityValue(expanded.wrappedValue ? "expanded" : "collapsed")
        .accessibilityHint(expanded.wrappedValue ? "Collapse group" : "Expand group")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { toggleSection(expanded) }
    }

    /// Flip a group's expansion, animating both the chevron's rotation and the rows' insertion/removal.
    private func toggleSection(_ expanded: Binding<Bool>) {
        withAnimation(.snappy(duration: 0.15)) { expanded.wrappedValue.toggle() }
    }

    /// Equatable key for `.task(id:)` so the read re-runs on a path change, a watcher token change, or
    /// a local action refresh (#64).
    private struct RefreshKey: Equatable {
        let rootPath: String
        let token: Int
        let action: Int
    }

    // MARK: - Context-menu actions (#64)

    /// Route a row's context-menu action: "Open Source" opens the file in the viewer; stage and
    /// unstage are reversible, so they run immediately; discard is destructive, so it opens the
    /// confirmation alert instead of acting now.
    private func handle(_ action: ChangedFileAction, on status: GitFileStatus, staged: Bool) {
        switch action {
        case .openSource:
            // Resolve the repo-root-relative path to an absolute URL, the same way a row's diff open
            // does. A no-op if the root isn't known yet — the menu item only exists once a status read
            // has found it.
            guard let repositoryRoot = result.repositoryRoot else { return }
            onOpenSource(status.url(under: repositoryRoot))
        case .stage:
            perform { await GitStageService.stage(path: status.path, in: $0, attributedTo: root) }
        case .unstage:
            perform { await GitStageService.unstage(path: status.path, in: $0, attributedTo: root) }
        case .discard:
            pendingDiscard = PendingDiscard(status: status, staged: staged)
        }
    }

    /// Run the confirmed discard for `pending`.
    private func confirmDiscard(_ pending: PendingDiscard) {
        perform {
            await GitStageService.discard(
                pending.status, staged: pending.staged, in: $0, attributedTo: root)
        }
    }

    /// Run a git action against the repository root, then either force a status re-read (success) or
    /// surface its message (failure). Every action here runs in the repository root — the stage and
    /// discard ones need it as their cwd for git to resolve their paths — so each call site also passes
    /// `root`, the workspace, as its Activity-pane attribution (see
    /// `ProcessRunner.Configuration.attributionDirectory`). A no-op if the repository root isn't known
    /// yet — actions only originate from rows or the branch header, which exist only once a status read
    /// has found it. Pass `tracksProgress` for the slow branch-header network actions (fetch/pull/push,
    /// f-176) so `branchActionInFlight` drives the header spinner and disables the menu while one runs.
    private func perform(
        tracksProgress: Bool = false,
        _ operation: @escaping (URL) async -> Result<Void, GitActionError>
    ) {
        guard let repositoryRoot = result.repositoryRoot else { return }
        if tracksProgress { branchActionInFlight = true }
        // Chain behind any in-flight action so git writes run sequentially, not concurrently: two at
        // once would race for `.git/index.lock` and fail the loser with a spurious lock error. The
        // pane's own status read can't collide — it runs with `--no-optional-locks` (`GitStatusReader`).
        let previous = actionChain
        actionChain = Task { @MainActor in
            await previous?.value
            let outcome = await operation(repositoryRoot)
            if tracksProgress { branchActionInFlight = false }
            switch outcome {
            case .success:
                actionRefresh += 1
            case .failure(let failure):
                actionError = failure.message
            }
        }
    }

    /// The confirmation alert's body, spelling out what discard does for this file — an irreversible
    /// delete for an untracked or newly-staged file, otherwise a loss of the uncommitted edits.
    private func discardMessage(for pending: PendingDiscard) -> String {
        let name = pending.status.displayName
        if pending.status.kind == .untracked {
            return "“\(name)” is untracked. Discarding permanently deletes it. This can't be undone."
        }
        if pending.staged && pending.status.kind == .added {
            return "“\(name)” is a new file. Discarding unstages and permanently deletes it. This can't be undone."
        }
        if pending.staged {
            // A staged discard restores the file to HEAD (`restore --staged --worktree`), so it drops
            // both the staged change and any unstaged working-tree edits to the same file — spell that
            // out, since the file may also have a separate unstaged half the user isn't looking at.
            return "This restores “\(name)” to the last commit, discarding both its staged and unstaged changes. This can't be undone."
        }
        return "This reverts your uncommitted changes to “\(name)”. This can't be undone."
    }
}

/// Attaches the branch header's Fetch / Pull / Push context menu (f-176) — but only for a named
/// branch (`enabled`), leaving a detached HEAD menu-less rather than offering a push/pull of a branch
/// that doesn't exist. The items disable while a network action is `inFlight` so a second can't be
/// stacked mid-run. Packaged as a `ViewModifier`, mirroring `ChangedFileContextMenu`, to keep the
/// conditional attach out of the header's builder.
private struct BranchHeaderContextMenu: ViewModifier {
    let enabled: Bool
    let inFlight: Bool
    let onFetch: () -> Void
    let onPull: () -> Void
    let onPush: () -> Void

    func body(content: Content) -> some View {
        if enabled {
            content.contextMenu {
                Button("Fetch", action: onFetch)
                    .disabled(inFlight)
                    .accessibilityIdentifier("changed-files-branch-fetch")
                Button("Pull", action: onPull)
                    .disabled(inFlight)
                    .accessibilityIdentifier("changed-files-branch-pull")
                Button("Push", action: onPush)
                    .disabled(inFlight)
                    .accessibilityIdentifier("changed-files-branch-push")
            }
        } else {
            content
        }
    }
}

/// A row's context-menu action: opening the file's source (#111), the reversible stage/unstage, or
/// the destructive discard (#64).
private enum ChangedFileAction {
    case openSource
    case stage
    case unstage
    case discard
}

/// The file targeted by a pending discard confirmation (#64): its status and which group (staged /
/// unstaged) it was listed under, together selecting the discard command in `GitStageService`.
private struct PendingDiscard: Equatable {
    let status: GitFileStatus
    let staged: Bool
}

/// One row in the changed-files pane: a colored status glyph, the file name, and its directory in
/// dimmed secondary text so the same name in different folders is distinguishable in a narrow pane.
private struct ChangedFileRow: View {
    let status: GitFileStatus
    /// Whether this row is in the staged group. Selects which diff to open (staged vs working-tree),
    /// and keeps accessibility identifiers unique: a file changed in both halves renders one row per
    /// group with the same path, so the path alone would collide.
    let staged: Bool
    let repositoryRoot: URL
    let onOpenDiff: (DiffSource) -> Void

    /// Run a context-menu action (#64) for this row — the parent resolves it against this row's
    /// `status` and group.
    let onAction: (ChangedFileAction) -> Void

    var body: some View {
        HStack(spacing: 6) {
            badge
            VStack(alignment: .leading, spacing: 1) {
                Text(status.displayName)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let detail = secondaryText {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 0)
        }
        // Dim rows whose diff can't be shown (untracked directories, non-UTF-8 paths) so they don't
        // look like a click target that silently does nothing. A deleted file stays full-strength: its
        // source is gone but its diff opens fine (f-175).
        .opacity(status.isDiffViewable ? 1 : 0.5)
        .contentShape(Rectangle())
        // Open this row's diff on single click. Skipped only for entries with no viewable diff (an
        // untracked directory or a non-UTF-8 path); a deleted file's diff opens like any other (f-175).
        .onTapGesture {
            guard status.isDiffViewable else { return }
            onOpenDiff(DiffSource(status: status, staged: staged, repositoryRoot: repositoryRoot))
        }
        .help(helpText)
        .accessibilityIdentifier("changed-file-\(staged ? "staged" : "unstaged")-\(status.path)")
        // Stage/unstage and discard (#64). Suppressed for a non-UTF-8 path (`pathIsValid == false`,
        // #36): `status.path` is then a lossy rendering that wouldn't round-trip back to the real
        // on-disk file, so a git command built from it could target the wrong path — better to offer
        // no action than a wrong one. Packaged as a `ViewModifier` so the empty-menu case attaches
        // nothing rather than popping a blank menu (see `ChangedFileContextMenu`).
        .modifier(ChangedFileContextMenu(
            staged: staged, enabled: status.pathIsValid, openable: status.isOpenable, onAction: onAction))
    }

    /// A fixed-width letter badge (M, A, D, R, C, T, ?, !) tinted by change kind — the compact,
    /// at-a-glance status convention familiar from other git UIs.
    private var badge: some View {
        Text(String(letter))
            .font(.system(.caption, design: .monospaced).weight(.bold))
            .foregroundStyle(color)
            .frame(width: 14)
    }

    private var letter: Character {
        switch status.kind {
        case .modified: return "M"
        case .added: return "A"
        case .deleted: return "D"
        case .renamed: return "R"
        case .copied: return "C"
        case .typeChanged: return "T"
        case .untracked: return "?"
        case .conflicted: return "!"
        }
    }

    private var color: Color {
        switch status.kind {
        case .modified, .typeChanged: return .orange
        case .added: return .green
        case .deleted, .conflicted: return .red
        case .renamed, .copied: return .blue
        case .untracked: return .secondary
        }
    }

    /// The dimmed second line beneath the name. For a rename/copy it's the source path (so the move
    /// is visible); otherwise the containing directory, or `nil` at the repo root.
    private var secondaryText: String? {
        if status.kind == .renamed || status.kind == .copied, let originalPath = status.originalPath {
            return "← \(originalPath)"
        }
        return status.directory
    }

    private var helpText: String {
        if let original = status.originalPath {
            return "\(original) → \(status.path)"
        }
        return status.path
    }
}

/// Attaches a changed-file row's context menu — "Open Source" (#111), stage/unstage, and discard
/// (#64) — and only when `enabled` (a valid, addressable path), leaving the row menu-less otherwise so
/// a right-click doesn't pop an empty menu. The menu's actions depend on the row's group: an unstaged
/// row can be **staged**, a staged one **unstaged**, and either can have its changes **discarded**.
/// "Open Source" is shown only for an `openable` row (not a deleted file or untracked directory), so
/// it never offers to open a path with nothing to open. Packaged as a `ViewModifier` to keep the
/// conditional attach out of the row's `body`: a non-UTF-8 path yields no actions at all, so the menu
/// is genuinely empty there (unlike the workspace-list rows, whose menus always carry "Set to Idle").
private struct ChangedFileContextMenu: ViewModifier {
    let staged: Bool
    let enabled: Bool
    let openable: Bool
    let onAction: (ChangedFileAction) -> Void

    func body(content: Content) -> some View {
        if enabled {
            content.contextMenu {
                if openable {
                    Button("Open Source") { onAction(.openSource) }
                    Divider()
                }
                if staged {
                    Button("Unstage") { onAction(.unstage) }
                } else {
                    Button("Stage") { onAction(.stage) }
                }
                Divider()
                Button("Discard Changes…", role: .destructive) { onAction(.discard) }
            }
        } else {
            content
        }
    }
}
