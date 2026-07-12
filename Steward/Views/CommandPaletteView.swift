import SwiftUI

/// The command palette (#87): a search-box control in the workspace toolbar that, when clicked,
/// expands into a popover listing the workspace's custom commands (#29) and — as you type — files in
/// the workspace. Selecting a command runs it in the shell pane; selecting a file opens and pins it.
///
/// The toolbar control is a *button styled as a search field*, not an editable field, and the real
/// text field lives inside the popover. That's deliberate: a `.popover` takes key focus when it
/// opens, so an editable field in the toolbar would lose focus the instant the results appeared. A
/// button that opens a popover whose own field auto-focuses keeps typing and results in the same
/// window and dodges that focus fight — while still reading as "a search box you click to expand".
///
/// Ownership: the palette is placed in `WorkspaceListView`'s detail toolbar (its `.principal` group),
/// which is the one detail placement that renders — a second `.toolbar` on the `.id`-keyed
/// `WorkspaceView`, and a `.navigation`-placed item, both dropped silently. `WorkspaceListView`
/// supplies `onRun`/`onOpenFile`, which reach the workspace's shell and file tabs through the shared
/// session managers (the same singletons `WorkspaceView` looks up). The file list is enumerated
/// lazily each time the popover opens (see `WorkspaceFileEnumerator`).
struct CommandPaletteView: View {
    /// The workspace's custom commands (#29), shown when the query is empty and searched by name.
    let commands: [WorkspaceCommand]

    /// The workspace root, used both to enumerate files to search and to compute each result's
    /// workspace-relative display path.
    let root: URL

    /// Run a command — routed by `WorkspaceListView` to the shell pane's `runInWorkspaceRoot`.
    let onRun: (WorkspaceCommand) -> Void

    /// Open and pin a file — routed by `WorkspaceListView` to `FileTabs.openInNewTab`, the same pin
    /// path as the browser's double-click ("opens it and pins it").
    let onOpenFile: (URL) -> Void

    /// The tallest the results list grows to before it scrolls (see `resultsHeight`). Caps the
    /// otherwise content-sized popover so a broad query can't produce a window-height list.
    private static let maxResultsHeight: CGFloat = 360

    /// Whether the results popover is open.
    @State private var isPresented = false

    /// The live search text. Reset to empty each time the palette opens so it starts by showing the
    /// available commands.
    @State private var query = ""

    /// The workspace files to search, enumerated when the popover opens (bounded, off-main). Empty
    /// until the first enumeration lands and while a non-git/empty tree yields nothing.
    @State private var files: [PaletteFileMatch] = []

    /// Index of the highlighted row within `rows`, for keyboard navigation. Clamped to the current
    /// result count; reset to the top whenever the query changes.
    @State private var selection = 0

    /// Set true only when an arrow key moved `selection`, so the results list auto-scrolls to keep
    /// the highlight visible for *keyboard* navigation but not when a mouse *hover* moves the
    /// highlight — otherwise hovering a partially-visible row would snap it to center and shift the
    /// rows under the cursor, causing scroll jitter. Cleared once the scroll has been applied.
    @State private var scrollToSelection = false

    /// Focus for the popover's search field, raised on appear so the user can type immediately.
    @FocusState private var fieldFocused: Bool

    /// A single selectable/executable row: a command or a file match. Drives keyboard navigation and
    /// the click actions.
    private enum Row: Hashable {
        case command(WorkspaceCommand)
        case file(PaletteFileMatch)
    }

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                Text("Search commands & files")
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .frame(width: 240)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(Color(nsColor: .textBackgroundColor))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .stroke(Color(nsColor: .separatorColor))
            )
            .contentShape(RoundedRectangle(cornerRadius: 6))
        }
        .buttonStyle(.plain)
        .keyboardShortcut("k", modifiers: .command)
        .help("Search and run commands, or open workspace files (⌘K)")
        .accessibilityLabel("Command palette")
        .popover(isPresented: $isPresented, arrowEdge: .bottom) {
            popoverContent
        }
    }

    // MARK: - Popover

    private var popoverContent: some View {
        VStack(spacing: 0) {
            searchField
            Divider()
            resultsArea
        }
        .frame(width: 380)
        // Enumerate the workspace files (off-main) while the popover is open, for the *current*
        // `root`. Runs on each open, so it also handles a workspace switch: the palette lives in
        // `WorkspaceListView`'s toolbar with stable identity (its `@State`, including `files`, is
        // *not* rebuilt on switch), but `root` updates and `toggle()` clears the query on open, so
        // the next open re-enumerates the new workspace's files and the empty query shows none until
        // it lands — no stale cross-workspace results surface. Between opens the previous list stays
        // in `files` so reopening within a workspace shows instant results.
        .task {
            files = await WorkspaceFileEnumerator.matches(under: root)
        }
    }

    private var searchField: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
            TextField("Search commands & files", text: $query)
                .textFieldStyle(.plain)
                .focused($fieldFocused)
                .onSubmit(activateSelection)
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .help("Clear")
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        // Raise focus from `.task` rather than `.onAppear`: setting `@FocusState` in `onAppear`
        // sometimes doesn't take on a popover's first presentation, so the first ⌘K would open an
        // unfocused field.
        .task { fieldFocused = true }
        // Reset the highlight to the top on every keystroke so Return always acts on the best match.
        .onChange(of: query) { selection = 0 }
        // Arrow keys move the highlight even while the text field holds focus (a single-line field
        // ignores up/down, so the events propagate here).
        .onKeyPress(.downArrow) { moveSelection(by: 1); return .handled }
        .onKeyPress(.upArrow) { moveSelection(by: -1); return .handled }
    }

    @ViewBuilder
    private var resultsArea: some View {
        let results = results
        if results.isEmpty {
            emptyState
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(rows(from: results).enumerated()), id: \.offset) { index, row in
                            header(before: index, in: results)
                            rowButton(row, index: index)
                                .id(index)
                        }
                    }
                    .padding(.vertical, 4)
                }
                // Pin the scroll view to a *determinate* height sized to the results, capped at
                // `maxResultsHeight`. A bare `.frame(maxHeight:)` isn't enough: a `ScrollView` has no
                // intrinsic content height, so inside a popover (which sizes to fit) it collapses to
                // near-zero and clips the rows — most visible with a files-only result set, where
                // there are no command rows to prop the height up. Growing with the row count and
                // only scrolling once it hits the cap fixes that.
                .frame(height: resultsHeight(for: results))
                // Keep the highlighted row visible as *arrow keys* move it past the fold — but only
                // then. `scrollToSelection` is set solely by `moveSelection`, so a mouse hover (which
                // also updates `selection`) doesn't recenter and jitter the list.
                .onChange(of: selection) {
                    guard scrollToSelection else { return }
                    scrollToSelection = false
                    proxy.scrollTo(selection, anchor: .center)
                }
            }
        }
    }

    /// Estimated pixel height for `results`, so the popover grows with the rows instead of collapsing
    /// (see `resultsArea`). Rows are two-line (name + subtitle) and each source contributes one
    /// section header; the per-row/header estimates are deliberately a touch generous so the last row
    /// is never clipped, and the whole thing is capped at `maxResultsHeight`, past which it scrolls.
    private func resultsHeight(for results: PaletteResults) -> CGFloat {
        let rowCount = results.commands.count + results.files.count
        let headerCount = (results.commands.isEmpty ? 0 : 1) + (results.files.isEmpty ? 0 : 1)
        let content = CGFloat(rowCount) * 50 + CGFloat(headerCount) * 28 + 8
        return min(content, Self.maxResultsHeight)
    }

    /// The section header shown before the first command row and before the first file row, so the
    /// two sources read as labelled groups without a separate header model.
    @ViewBuilder
    private func header(before index: Int, in results: PaletteResults) -> some View {
        if index == 0 && !results.commands.isEmpty {
            sectionHeader("Commands")
        } else if index == results.commands.count && !results.files.isEmpty {
            sectionHeader("Files")
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 12)
            .padding(.top, 6)
            .padding(.bottom, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func rowButton(_ row: Row, index: Int) -> some View {
        Button {
            activate(row)
        } label: {
            rowLabel(row)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .background(
                    index == selection
                        ? Color.accentColor.opacity(0.18)
                        : Color.clear,
                    in: RoundedRectangle(cornerRadius: 5)
                )
        }
        .buttonStyle(.plain)
        // Hovering the row previews it as the selection, so a click and Return agree on the target.
        .onHover { hovering in if hovering { selection = index } }
    }

    @ViewBuilder
    private func rowLabel(_ row: Row) -> some View {
        switch row {
        case .command(let command):
            HStack(spacing: 8) {
                Image(systemName: "terminal")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 1) {
                    Text(command.name)
                    Text(command.command)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                // The assigned keyboard shortcut (#90), on the trailing edge like a menu item's key
                // equivalent. Shown only when the command has a valid parsed shortcut.
                if let shortcut = command.parsedShortcut {
                    Spacer(minLength: 8)
                    Text(shortcut.display)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }
        case .file(let file):
            HStack(spacing: 8) {
                Image(systemName: "doc")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 1) {
                    Text(file.url.lastPathComponent)
                    Text(file.relativePath)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
        }
    }

    private var emptyState: some View {
        Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "No commands yet — the + button opens Settings to add one. Start typing to search files, too."
            : "No matching commands or files.")
            .font(.callout)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 12)
    }

    // MARK: - Results

    private var results: PaletteResults {
        CommandPaletteMatcher.results(query: query, commands: commands, files: files)
    }

    /// The flat, ordered rows for `results` — commands then files — mirroring the display order so a
    /// row index lines up with the highlight and the section headers.
    private func rows(from results: PaletteResults) -> [Row] {
        results.commands.map(Row.command) + results.files.map(Row.file)
    }

    // MARK: - Actions

    /// Toggle the palette — the click and ⌘K action. Closes it if it's open (so ⌘K works both ways),
    /// otherwise opens it: clear the last query so it starts on the command list and reset the
    /// highlight.
    private func toggle() {
        if isPresented {
            isPresented = false
            return
        }
        query = ""
        selection = 0
        isPresented = true
    }

    /// Move the highlight by `delta`, clamped to the current rows so it can't run off either end, and
    /// arm the results list to scroll to it (see `scrollToSelection`) — this is the keyboard path.
    private func moveSelection(by delta: Int) {
        let count = rows(from: results).count
        guard count > 0 else { return }
        let clamped = min(max(selection + delta, 0), count - 1)
        // Only arm the scroll when the highlight actually moves — otherwise the flag would linger
        // (an at-a-boundary arrow press changes nothing) and be consumed by the next hover.
        guard clamped != selection else { return }
        scrollToSelection = true
        selection = clamped
    }

    /// Run the highlighted row — the Return-key path. A no-op when there are no results.
    private func activateSelection() {
        let rows = rows(from: results)
        guard rows.indices.contains(selection) else { return }
        activate(rows[selection])
    }

    /// Perform a row: run the command in the shell pane, or open and pin the file, then close the
    /// palette.
    private func activate(_ row: Row) {
        switch row {
        case .command(let command):
            onRun(command)
        case .file(let file):
            onOpenFile(file.url)
        }
        isPresented = false
    }
}
