# Markdown preview — manual checks

Open this file in Steward's file viewer and turn on the **preview** toggle. Cases 1–10 cover local
image resolution (f-181); cases 11–13 cover selection, links, and styling (f-206).

Across this file and `nested/deep.md`, every image should render except the two marked
**should NOT render** — deliberate negative controls (case 9 here, and one in `nested/deep.md`).

Much less rides on this file than it used to. f-206 replaced the MarkdownUI preview with a `WKWebView`
rendering cmark-gfm's HTML, and rendering to a *string* is testable: `MarkdownHTMLTests` covers the GFM
syntax, the dangerous-tag filter, and the security policy, while `MarkdownPreviewWebViewTests` drives a
real web view headlessly to prove local images are served and the re-render path works. What's left
here is what only an eye can judge — that the page actually *looks* right beside the editor — plus the
end-to-end wiring from a real file on disk.

The history is still worth knowing, because two of these cases exist to catch specific past failures.
Local images used to fail with an *invisible* symptom — no broken-image glyph, no gap, nothing to
suggest a load had been attempted — for two independent reasons: no `baseURL`, so relative paths never
resolved; and MarkdownUI's NetworkImage loader rejecting any response that wasn't an `HTTPURLResponse`
with a 2xx status, which killed **every** `file://` load. Both are gone: the page carries a `<base
href>` and images are served by the app's own URL scheme handler.

MarkdownUI also routed images down two paths — a paragraph of only images one way, an image mixed with
text another — and *linked* images inline with text (case 6) could not be drawn at all. A web view has
no such split, so case 6 now renders, and that inline images are no longer sized at their natural 128pt
is the visible sign the whole two-path workaround is gone.

---

## 1. Same-directory relative

`![](sibling.png)`

![Sibling icon](sibling.png)

## 2. Subdirectory relative — the case from the issue

`![](images/icon.png)` — the common repo-README shape.

![Icon in images/](images/icon.png)

## 3. Explicit `./` relative

`![](./images/icon-dev.png)`

![Dev icon via ./](./images/icon-dev.png)

## 4. Relative *link* (not an image)

Links resolve against the same `baseURL`. This should point at the repo's `AGENTS.md`, two levels up
from this file:

[Link to ../../AGENTS.md](../../AGENTS.md)

## 5. Image inline with text — formerly the *other* code path

This paragraph mixes text and an image. Under MarkdownUI it took a separate rendering path that needed
its own fix, and embedded at the image's natural size (128pt), pushing the line's height out. See the
![icon](images/icon.png) sitting in this sentence — it should appear, and now at its natural size in
normal page flow like any other HTML image.

## 6. One-line *linked* badge row — fixed by f-206

Badges wrapped in links, on one line, are the case MarkdownUI **could not** draw: it discarded any
image inside a link when rendering inline with text. It was marked "should NOT render" here for two
cards. Both badges should now appear:

[![Icon](sibling.png)](https://example.com) [![Dev icon](images/icon-dev.png)](https://example.com)

The same two badges on **separate lines**, which used to be the only form that worked:

[![Icon](sibling.png)](https://example.com)
[![Dev icon](images/icon-dev.png)](https://example.com)

## 7. Remote URL — the only case that worked before the fix (needs network)

![Remote image](https://raw.githubusercontent.com/github/explore/main/topics/swift/swift.png)

## 8. Absolute `file://` URL

Broken before the fix as well — it hit the same loader guard as the relative cases.

> **Edit this path to match your checkout.** It is hardcoded to one clone, so from a linked worktree or
> a different clone it renders blank — looking exactly like the bug under test rather than a stale path.

![Absolute file URL](file:///Users/adi/code/ghcom/adimoldovan/steward/Tools/markdown-preview-test/images/icon.png)

---

## 9. Broken on purpose — should NOT render

This path does not exist. It should stay blank; if it renders, something is resolving paths it
shouldn't.

![Missing](images/does-not-exist.png)

---

## 10. Per-file resolution

Open [nested/deep.md](nested/deep.md) too. It sits one directory deeper and reaches back up with
`../images/icon.png`. It proves `baseURL` tracks **the file being previewed**, not the workspace root —
the same `images/icon.png` string must resolve differently from each file.

---

## 11. Selection and copy (f-206)

The point of the web view. f-200 got selection *within* one block; this must now span the document.

- **Drag across blocks.** Start in this paragraph and drag down through the list and the table in case
  13 — the selection must run continuously through all of them, including into table cells and code
  blocks. Under MarkdownUI it stopped at the first block boundary.
- **⌘A selects the whole document**, with the preview focused (click it first).
- **⌘C keeps formatting.** Copy a range covering a heading, some **bold** text, a list, and a link,
  then paste into TextEdit (in Rich Text mode), Notes, or a Google Doc: the structure and styling must
  survive, because the clipboard carries HTML. Pasting into a plain-text editor gives plain text.
- **Code blocks** are selectable, and a drag inside one that reaches the edge now auto-scrolls it —
  the whole of this line can be dragged over:

  ```swift
  let aVeryLongLineThatOverflowsTheCodeBlockHorizontally = "drag to the right edge; it should scroll"
  ```

## 12. Links (f-206)

Each of these has a different destination, and clicking must never navigate the preview itself away
from this document — if the pane ever shows another page, that's the bug.

- **External** → opens in your default browser, outside Steward:
  [example.com](https://example.com)
- **Another file in the project** → opens as a *file tab* in the viewer, like a browser single-click:
  [../../AGENTS.md](../../AGENTS.md)
- **In-page anchor** → scrolls this preview to the heading, without opening anything:
  [jump to case 1](#1-same-directory-relative)
- **A file that does not exist** → does nothing at all, silently:
  [nope.md](nope.md)
- **A file outside the workspace** → also does nothing, even though it exists. The preview is bounded by
  the workspace root, so this can't open an editable buffer over it:
  [/etc/hosts](/etc/hosts)

The document itself must not be able to move the pane either. This file carries a live
`<meta http-equiv="refresh" content="0;url=https://example.com/">` right here — the tag filter doesn't
strip it and CSP doesn't govern navigation, so the *only* thing refusing it is the navigation delegate.
If this pane ever shows example.com, that's the bug.

<meta http-equiv="refresh" content="0;url=https://example.com/">


## 13. Styling and live update (f-206)

The stylesheet is hand-written CSS, so this is the part only an eye can check. Beside the editor, the
preview's background must be the *same* `#1E1E1E` — no seam at the divider — in both light and dark
system appearance.

| Element | What to look for |
| --- | --- |
| Table | This one: bordered, header row bold, alternating row background |
| ~~Strikethrough~~ | Struck through |
| `inline code` | Subtle rounded background, monospace |
| Blockquote | The one below, with a left rule |

> A blockquote: muted text with a vertical rule down its left edge.

- [x] A checked task-list item — checkbox, no bullet
- [ ] An unchecked one

<details>
<summary>A raw-HTML disclosure (click me)</summary>

Raw HTML passes through, so this expands. `<script>` tags do not — they render as visible text, which
is the point of the tag filter and the page's `script-src 'none'` policy.

</details>

**Live update:** type into the editor on the left and watch this pane. It should re-render about
200 ms after you stop typing — *without* the scroll position jumping back to the top. Scroll down here
first, then edit, to check that. Open the disclosure above first as well: it must still be open after
the re-render, since a re-render that collapsed it would fight every keystroke.
