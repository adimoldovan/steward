# StewardX Phase 8 — Markdown preview

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, §"Phase 8".
**Surveys:** `.superpowers/sdd/2026-09-17-stewardx-phase-8-markdown-preview/survey-*.md`, cited as `render §5`,
`pane §4`, `seams §2`. **Every exact value lives in a survey, not here.** This plan argues; the surveys specify.

---

## What is already built

Phases 0 to 7 are complete and on `main`: the sidebar, terminals, files with Monaco and tabs, git, workspace
management, worktrees, and the integrations with the in-column browser. A markdown file today opens in Monaco as
plain text, with Monaco's own markdown colouring. Nothing renders it.

Phase 8 replaces 1,723 lines of Swift and 1,960 lines of its tests. It is a third of Phase 7's size, but it is
the first phase whose main risk is **untrusted input**: a README from a cloned repository.

---

## Global Constraints

1. **Shipped dependencies grow by the one addition the design planned: `markdown-it` and one GFM plugin,
   `markdown-it-footnote`**, pinned exactly (P8-R4). Nothing else. The design doc changes first, in the same task. Build and test
   tooling (`@types/*`) is not rationed.
2. **No UI framework.** Hand-written DOM, VS Code tokens, codicons. A component returns a `View` (`{ el, dispose }`).
3. **Both apps stay buildable and launchable** on every commit. The Swift tree is not touched, including
   `Tools/markdown-preview-test/`.
4. **`~/.config/steward/` is read-only.** StewardX writes only `~/.config/stewardx/`.
5. **No `node:*` import reaches the renderer.**
6. **The preview never reaches the browser partition** `persist:stewardx-browser` (inherited P7-R16).
7. **Run the full e2e suite after every task, and again before the phase closes.** The controller's sandbox
   cannot launch Electron, so the user runs it; a task is not complete until that run is green.
8. **Test safety (binding, from the Phase 7 incident).** No destructive command text anywhere
   (`test/noDestructivePayloads.test.ts` enforces it). No mutation may reach a real process, a shell command line,
   a path or quoting. Traversal fixtures name harmless targets and are only ever *read*, never written or deleted.
   No private data in any output.

---

## The constraint that decides the phase

**The rendered document can do nothing but be looked at.** Every rule in the README's markdown section serves
that sentence, and each is held by two independent layers, so one mistake is not a hole:

| threat | layer 1 | layer 2 |
|---|---|---|
| script | the frame's `sandbox` has no `allow-scripts` | the frame's CSP `script-src 'none'`, and the tag filter |
| navigation (a click, `<meta http-equiv="refresh">`, a form) | the parent routes every click and denies by default; the rewrite drops `meta` and `base`; the parent cancels `submit`, and the frame CSP has `form-action 'none'` | the app CSP `frame-src blob:` and main's `webRequest` filter, which cancels every subframe request except the PDF preview |
| disk read outside the workspace | the renderer rewrites every `src` to the preview scheme, dropping what it cannot place | main's scheme handler checks containment after decoding, and serves only image types under a size cap |
| network | the frame CSP allows `https:` images only | `default-src 'none'` |

`about:` URLs make no request, so neither navigation layer sees them; the view's recovery puts the document back, and
such a page carries nothing.

The e2e acceptance tests attack layer 1 and layer 2 together, in the real app. Unit tests prove each layer alone.

---

## Rulings

**P8-R1 — the preview is an `<iframe srcdoc>` with `sandbox="allow-same-origin"` and nothing else.**
Three surveys converge (`pane Q1`, `seams Q1`); `render Q8` proposed a frame loaded from the preview scheme. That
frame is cross-origin, so the parent could neither swap the body in place (scroll keeping, `pane §7`) nor catch a
click without script inside the frame, which the design forbids. Same origin with no script is safe: nothing in
the frame can run, and the parent holds the DOM.
The frame's shell document is written once; each render replaces its body in place.
*Cost if wrong:* a frame hosting change in one module; the e2e attacks catch a leak.

**P8-R2 — the app CSP widens by exactly `https:` and `stewardx-markdown:` in `img-src`, plus `frame-src 'self'`
if the srcdoc needs it.** A srcdoc frame inherits the host CSP (`seams §2.4`), so without this no badge or local
image loads. The frame's own `<meta>` CSP stays strict (`render §3`), and the two policies intersect. The design
doc records the widening in the same task.
*Cost if wrong:* the app window can show a remote image; script stays dead.

**P8-R3 — every `src` and `href` is rewritten in an inert document before it reaches the frame.** The renderer
parses the rendered HTML with `DOMParser` (which loads nothing), resolves each URL against the file's own
directory, and writes absolute URLs: images under the workspace become `stewardx-markdown:` URLs, `https:` stays,
everything else is removed. Without this, a relative `src` resolves against `file:///…/out/renderer/`
(`seams §2.4c`). The rewrite is a pure function over a `Document`, tested in happy-dom.
*Cost if wrong:* a broken image, never a leak — main's handler is the second layer.

**P8-R4 — dependencies: `markdown-it` and `markdown-it-footnote`; task lists and heading ids are written in-tree.**
`markdown-it-footnote` is from the markdown-it organisation. `markdown-it-task-lists` is unmaintained since 2017
and its rule is about forty lines (`render Q4`). Heading ids are **new behaviour**, not a port — cmark emitted none
(`render §1.6`) — but README tables of contents and the harness's own anchor case need them (`render Q3`). No
`markdown-it-anchor`. `linkify: true`, `fuzzyLink` off (`render Q5`), `validateLink` default (`render Q10`).
*Cost if wrong:* one plugin swap.

**P8-R5 — accept markdown-it's output shapes; rewrite the Swift assertions that pinned cmark's.** `<s>` not
`<del>`, `class="language-…"` not `<pre lang>`, `fn1` not `fn-1`, the task-list classes, and no single-tilde
strike (`render §4`, `Q2`, `Q6`). Nothing reads those shapes. Every override is code to keep.
*Cost if wrong:* a CSS selector or an override later.

**P8-R6 — the tag filter is GitHub's, exact, over `html_block` and `html_inline` tokens only.** Nine names, the
rules in `render §2`. Not over the whole string (`render Q7`). Not `html: false`, which escapes `<details>`.
*Cost if wrong:* a new plugin that emits raw HTML elsewhere bypasses it; the CSP still holds.

**P8-R7 — the image scheme is `stewardx-markdown://local/<workspaceID>/<percent-encoded absolute path>`, handled in
main on the default session only.** The host is constant so an id is never lower-cased (`seams Q4`). Main looks up
the root from the workspace id and never trusts a root from the renderer (`pane Q2`). Decode, refuse `\0`,
normalise, then check containment with the existing `isContained` (`render §5.8`). Serve only the image types in
`imageTypeFor`, which moves to `src/shared/`; refuse everything else. 16 MiB cap, read at most `cap + 1` bytes
from an open handle. Every refusal is the same 404. Registered `standard` and `secure`, never `bypassCSP`.
Serving images only is stricter than Steward, which served any file under the root.
*Cost if wrong:* a legitimate non-image resource does not load.

**P8-R8 — navigation: deny by default, route only a reader's click.** Fragment → scroll in the frame (heading ids,
P8-R4). A file under the workspace → open as a tab. `http:`, `https:`, `mailto:` → the system browser, through a
preview-specific gate in main; the existing `OPENABLE_SCHEMES` stays `https:`-only for its other callers
(`pane Q11`). Anything else does nothing. Main's `webRequest` filter cancels every subframe request except the PDF
preview's, as a pure decision function (`allowsRequest`) beside `browserGuard.ts`'s; `about:` URLs make no request
and are covered by the view's recovery. Steward's WebKit
bookkeeping (`selfNavigation`, `reissueLoad`) is not ported (`pane §8`).
*Cost if wrong:* a link does nothing it should.

**P8-R9 — no port of the two highlight providers or their three test files.** Monaco's markdown grammar covers
every element Steward coloured (`pane §11.4`). Colour drift is accepted.
*Cost if wrong:* a small `defineTheme` later.

**P8-R10 — the split reuses `SplitterView`.** Minimum 200 px each side, an `isFinite` guard in `clampRatio` (a
latent bug for every user of it), and a double-click reset. The editor element is re-parented, never disposed
(`seams §1.4`). The ratio is app-wide and persisted through a new `uiState` pair. The toggle is per open file,
default off, not persisted (`pane Q8`, f-69).
*Cost if wrong:* a ratio that does not survive a relaunch.

**P8-R11 — render on the renderer's main thread with Steward's debounce** (`pane §5`, `Q6`). A Worker only after
a measured jank; the code carries a `ponytail:` comment naming the ceiling.

**P8-R12 — ⌘A and ⌘C come from the Edit menu roles, proven in e2e; the preview's context menu (Copy, Select All)
uses the existing DOM overlay menu.** Copy uses the frame document's own copy, which keeps Chromium's `text/html`
(`pane Q5`, `seams Q9`).

**P8-R13 — link on paste ports as a DOM `paste` listener on the editor that applies one `executeEdits`**, so one
⌘Z undoes it, with every gate from `pane §10` (`pane Q9`).

**P8-R14 — `isMarkdown` is by extension**, a pure `src/shared/` function over Monaco's markdown extensions
(`seams Q10`).

---

## Tasks

Six tasks, in order. Task 1 and Task 2 are independent of each other; Task 3 needs both; Task 4 mounts Task 3.

### Task 1 — the renderer: markdown to safe HTML
Add `markdown-it` and `markdown-it-footnote` (exact pins, and `@types` as dev dependencies) after updating the
design doc's budget table (P8-R4). `src/shared/markdownHTML.ts`: one configured instance, the GitHub tag filter
(P8-R6), in-tree task lists and heading ids (P8-R4), output shapes per P8-R5. Port `MarkdownHTMLTests` per
`render §7.1`, rewritten where P8-R5 says. `isMarkdown` (P8-R14). All nine filtered names tested.

### Task 2 — the image scheme and the navigation guard, in main
`src/main/markdownResources.ts` per P8-R7 and `render §5`; `imageTypeFor` moves to `src/shared/`; the URL builder
and its inverse in `src/shared/`. Register the scheme privileged before ready and handle it on the default session.
The subframe request filter (P8-R8) as a pure function plus its `webRequest` wiring in `main.ts`. Port
`MarkdownPreviewResourcesTests` per `render §7.2`, including the `%2F..%2F` decode case and `\0`.

### Task 3 — the preview document
`src/renderer/markdownPreview.ts`: the frame (P8-R1), its shell and CSP and CSS per `render §3`, the inert rewrite
(P8-R3), the in-place body swap with scroll keeping, `<details>` state carry and recovery per `pane §7`, click
routing (P8-R8) including the preview-specific external gate in main, and the app CSP widening (P8-R2) with the
design doc note. Port the happy-dom-able half of `MarkdownPreviewWebViewTests` per `pane §14.2`; list the rest for
Task 4's e2e.

### Task 4 — the viewer: toggle, split, and the acceptance e2e
The preview chip and per-file toggle (`pane §2`, `§3`), the split (P8-R10), the debounce (P8-R11), mounted in
`fileViewer.ts` per `seams §1.6`. Port `MarkdownPreviewTests` and the meaningful `MarkdownSplitDividerHitTestTests`
per `pane §14`. **`e2e/markdownPreview.spec.ts`**, the phase's acceptance: a document with
`<meta http-equiv="refresh">` does not navigate the frame; `![](../../../../etc/passwd)` loads nothing; a
`<script>` and an `onerror` do not run; a local image loads; a file link opens a tab. Each attack asserts on the
frame, not only on the absence of an error.

### Task 5 — copy, context menu, link on paste
⌘A and ⌘C put HTML on the clipboard, proven in e2e by reading `clipboard.readHTML()` in main (P8-R12). The
preview context menu (P8-R12). Link on paste (P8-R13). Port `MarkdownPreviewContextMenuTests` and
`MarkdownLinkPasteTests` per `pane §14.3`, `§14.4`.

### Task 6 — close-out
The mutation sweep under constraint 8 — pure code only, with the pre-sweep grep. A harness parity check: every
case in `Tools/markdown-preview-test/README.md` (`render §9`) mapped to a test or to a stated reason, including
the two stale cases `render` found. The README's markdown section gains a short StewardX paragraph, as the mouse
section did. The comment-staleness pass.

---

## Acceptance

The parent plan's criterion: the two Swift test files port to Vitest, and in the real app a meta refresh does not
navigate the pane and `![](../../../../etc/passwd)` renders nothing; the path-traversal and CSP tests pass before
the phase merges.

`pane §14.2` shows a Vitest-only port of `MarkdownPreviewWebViewTests` would overstate what it proves: CSP,
sandbox, image loading and navigation exist only in Chromium. So the port is split — happy-dom for the swap and
recovery logic (Task 3), Playwright for every security claim (Task 4). The traversal test exists at both levels:
unit on main's handler (Task 2), e2e through the rendered page (Task 4).

---

## What this phase does not do

- **No syntax highlighting inside code blocks**, no admonitions, math, mermaid or emoji. Steward had none
  (`render §1.7`).
- **No port of the highlight providers** (P8-R9).
- **No change to the Swift tree** or to the manual harness.
- **Nothing is pushed.**
