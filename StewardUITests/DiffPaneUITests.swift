import AppKit
import XCTest

/// End-to-end UI test for the diff viewer, driving the real app against a throwaway git repo.
///
/// This exists because f-241 (file line numbers in the diff gutter) broke rendering in a way no unit
/// test could see: the gutter drew its numbers, and the diff text next to them drew nothing. The
/// accessibility tree is no help — it reports the text either way — and the headless rig in
/// `DiffGutterViewTests` can't see it either, because `cacheDisplay(in: gutter.bounds)` only ever
/// rasterizes the strip, and the whole bug was the strip painting *outside* its bounds. So the
/// assertion here is deliberately a *pixel* one, taken from the real screen: after opening a diff,
/// there must be ink to the right of the gutter.
final class DiffPaneUITests: XCTestCase {
    private var scratch: URL!

    /// The first accessibility snapshot of this app's tree is slow and variable — and this machine is
    /// shared with other agents — so the initial wait matches `FileSelectionUITests`' 120s. Everything
    /// after it is already on screen, so those waits stay short and a real failure reports in seconds
    /// rather than minutes.
    private let launchTimeout: TimeInterval = 120
    private let uiTimeout: TimeInterval = 20

    /// Wide enough that a missing hunk can't be mistaken for a narrow one, and long enough that the
    /// diff fills more than a couple of lines.
    private let addedLine = "let renderedDiffMustBeVisible = true"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override func tearDownWithError() throws {
        if let scratch {
            try? FileManager.default.removeItem(at: scratch)
        }
    }

    // MARK: - Fixture

    /// A real git binary. Not `/usr/bin/git`: that's the `xcrun` shim, and `xcrun` refuses to run
    /// inside the sandboxed UI-test runner ("cannot be used within an App Sandbox").
    private var gitExecutable: URL {
        get throws {
            let candidates = [
                "/opt/homebrew/bin/git",
                "/usr/local/bin/git",
                "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
            ]
            let found = candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
            return URL(fileURLWithPath: try XCTUnwrap(found, "no usable git binary found"))
        }
    }

    @discardableResult
    private func git(_ arguments: [String], in directory: URL) throws -> String {
        let process = Process()
        process.executableURL = try gitExecutable
        process.arguments = arguments
        process.currentDirectoryURL = directory
        // A committer identity the test owns, so this doesn't depend on the machine's git config.
        process.environment = ProcessInfo.processInfo.environment.merging([
            "GIT_AUTHOR_NAME": "Steward Tests", "GIT_AUTHOR_EMAIL": "tests@example.com",
            "GIT_COMMITTER_NAME": "Steward Tests", "GIT_COMMITTER_EMAIL": "tests@example.com",
        ]) { _, new in new }
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let output = String(decoding: data, as: UTF8.self)
        XCTAssertEqual(process.terminationStatus, 0, "git \(arguments.joined(separator: " ")) failed: \(output)")
        return output
    }

    /// A git repo holding one committed file with an unstaged edit, so the workspace has exactly one
    /// changed file to open a diff for.
    private func makeRepositoryWithAnUnstagedChange() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-diff-uitests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        scratch = directory

        let file = directory.appendingPathComponent("sample.swift")
        let committed = (1...40).map { "let line\($0) = \($0)" }.joined(separator: "\n") + "\n"
        try committed.write(to: file, atomically: true, encoding: .utf8)

        try git(["init", "--initial-branch=main"], in: directory)
        try git(["add", "sample.swift"], in: directory)
        try git(["commit", "-m", "seed"], in: directory)

        // Rewrite most of the file, so the diff is dense: every gutter row kind appears, and the pane
        // fills with text rather than a couple of lines a pixel probe could miss.
        var lines = committed.components(separatedBy: "\n")
        for index in stride(from: 1, to: 39, by: 2) { lines[index] = addedLine }
        try lines.joined(separator: "\n").write(to: file, atomically: true, encoding: .utf8)

        return directory
    }

    private func launchApp(rootedAt repository: URL) throws -> XCUIApplication {
        let configURL = scratch.appendingPathComponent("workspaces.json")
        let config = """
        { "workspaces": [
            { "id": "test-repo", "name": "Sample", "path": "\(repository.path)" }
        ] }
        """
        try config.write(to: configURL, atomically: true, encoding: .utf8)

        let app = XCUIApplication()
        app.launchEnvironment["STEWARD_CONFIG_PATH"] = configURL.path
        app.launchEnvironment["STEWARD_UI_TESTING"] = "1"
        app.launch()
        return app
    }

    // MARK: - Pixel probe

    /// The fraction of pixels in `rect` (in the image's own pixel coordinates) that differ from the
    /// editor background. The diff theme is near-black, and diff text is grey/green/red, so any real
    /// glyph registers well clear of the noise floor.
    private func inkRatio(of image: NSImage, in rect: NSRect) throws -> Double {
        let cgImage = try XCTUnwrap(image.cgImage(forProposedRect: nil, context: nil, hints: nil))
        let bitmap = NSBitmapImageRep(cgImage: cgImage)
        var inked = 0
        var total = 0
        // Stride 8, not 1: glyph strokes are several pixels wide at backing scale, so this still
        // finds text, and it keeps a *failing* run (which rescans until its deadline) quick.
        for x in stride(from: rect.minX, to: rect.maxX, by: 8) {
            for y in stride(from: rect.minY, to: rect.maxY, by: 8) {
                guard let pixel = bitmap.colorAt(x: Int(x), y: Int(y))?.usingColorSpace(.deviceRGB) else { continue }
                total += 1
                // `darkPlusDiff` paints a flat 0x1E1E1E background and colors only foregrounds, so
                // 0.28 sits well above the background and below every glyph color it uses.
                if pixel.redComponent > 0.28 || pixel.greenComponent > 0.28 { inked += 1 }
            }
        }
        XCTAssertGreaterThan(total, 0, "probed an empty region")
        return Double(inked) / Double(total)
    }

    // MARK: - Test

    /// Open the changed file's diff and prove the text renders beside the gutter.
    ///
    /// The regression this pins: the gutter's frame was always right, but with clipping off (the
    /// macOS-14 default) its background fill ran past that frame and across the whole pane, hiding
    /// the document behind the editor's own background while the numbers on top kept drawing — so it
    /// read as "the diff is missing" rather than as a gutter bug. Probing only the region *right* of
    /// the gutter is what makes the assertion mean "the diff is visible": the numbers alone would
    /// satisfy a whole-pane check, and so would the minimap.
    func testOpeningADiffRendersTheDiffTextBesideTheGutter() throws {
        let repository = try makeRepositoryWithAnUnstagedChange()
        let app = try launchApp(rootedAt: repository)

        let changedFile = app.descendants(matching: .any)
            .matching(identifier: "changed-file-unstaged-sample.swift").firstMatch
        XCTAssertTrue(
            changedFile.waitForExistence(timeout: launchTimeout),
            "the changed-files list never showed sample.swift"
        )
        // Click the row's centre explicitly: the tap gesture is on the row's content shape, and
        // `click()` on the matched container can land outside it.
        changedFile.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).click()

        // A working-tree diff titles its tab "<file> (Working Tree)" — see `DiffSource.title`.
        let tab = app.descendants(matching: .any)
            .matching(identifier: "diff-tab-sample.swift (Working Tree)").firstMatch
        XCTAssertTrue(tab.waitForExistence(timeout: uiTimeout), "clicking the changed file opened no diff tab")

        let pane = app.descendants(matching: .any).matching(identifier: "diff-pane").firstMatch
        XCTAssertTrue(pane.waitForExistence(timeout: uiTimeout), "the diff tab showed no diff text view")

        // The diff is read asynchronously and the editor lays out a tick later; poll rather than
        // asserting on the first frame, so a slow read doesn't read as a blank pane.
        // Probe only the text column: past the gutter, and stopping short of the minimap on the
        // trailing edge. The minimap draws the same document from its own layout manager, so leaving
        // it in the frame let a blank text view still register as ink.
        // 90 clears the ~70pt strip the 40-line fixture produces. Widen the fixture past 4-digit line
        // numbers and this has to grow with it, or the probe slides back over the numbers.
        let gutterWidth: CGFloat = 90
        let minimapWidth: CGFloat = 200
        var ratio = 0.0
        let deadline = Date().addingTimeInterval(10)
        repeat {
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
            let image = pane.screenshot().image
            let cgImage = try XCTUnwrap(image.cgImage(forProposedRect: nil, context: nil, hints: nil))
            let scale = pane.frame.width > 0 ? CGFloat(cgImage.width) / pane.frame.width : 1
            let bounds = NSRect(
                x: gutterWidth * scale,
                y: 0,
                width: CGFloat(cgImage.width) - (gutterWidth + minimapWidth) * scale,
                height: CGFloat(cgImage.height)
            )
            // A pane narrower than the two margins would give a negative width, which `CGRect`
            // standardizes back over the gutter — turning the probe into a false pass on the numbers.
            XCTAssertGreaterThan(bounds.width, 0, "the diff pane is too narrow to probe")
            ratio = try inkRatio(of: image, in: bounds)
        } while ratio < 0.005 && Date() < deadline

        XCTAssertGreaterThan(
            ratio, 0.005,
            "the diff pane is blank to the right of the gutter — the line numbers rendered but the diff did not"
        )
    }
}
