# Markdown preview — manual checks

Open this file in Steward's file viewer and turn on the **preview** toggle. Cases 1–10 cover local
image resolution (f-181); case 11 covers text selection (f-200). Both are render-surface behaviour
that `StewardTests` can't reach, so this file is the guard.

Across this file and `nested/deep.md`, every image should render except the three cases marked
**should NOT render**: two are deliberate negative controls (case 9 here, and one in `nested/deep.md`),
and one is an upstream limitation we chose not to fork around (case 6 here, which is a row of two
badges).

Two separate bugs made local images fail, and both had the *same* invisible symptom — no broken-image
glyph, no gap, nothing to suggest a load had even been attempted:

1. No `baseURL`, so relative paths never resolved at all.
2. MarkdownUI loads images through NetworkImage, whose loader accepts a response only if it is an
   `HTTPURLResponse` with a 2xx status. A `file://` load returns a plain `URLResponse`, so **every**
   local image failed — absolute ones included.

So case 7 (a remote URL) is the only case here that worked before the fix. Everything else was blank.

MarkdownUI also routes images down **two** paths — a paragraph holding only images goes one way, an
image mixed with text goes another — and each needed its own fix. Cases 5 and 6 cover the second path;
it was missed on the first attempt, so don't skip them. Case 6 also marks the one thing here that
stays broken on purpose: MarkdownUI simply cannot draw a *linked* image inline with text.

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

## 5. Image inline with text — the *other* code path

This paragraph mixes text and an image, so it renders through `InlineImageProvider` rather than
`ImageProvider`. See the ![icon](images/icon.png) sitting in this sentence — it should appear. It
embeds at the image's natural size (128pt), not scaled down to text height, so expect it to be large
and to push this line's height out. That's stock MarkdownUI behaviour, not a defect.

## 6. One-line *linked* badge row — should NOT render (upstream limitation)

Badges wrapped in links, on one line, take the inline path — and MarkdownUI cannot draw them.
`TextInlineRenderer` only draws a top-level image node; a link wrapping an image falls through to
`AttributedStringInlineRenderer.renderImage`, which is an empty function ("AttributedString does not
support images"). The images are fetched, then discarded. So this row stays blank, and no image
provider can change that:

[![Icon](sibling.png)](https://example.com) [![Dev icon](images/icon-dev.png)](https://example.com)

The same two badges on **separate lines** *should* render — the line break lets them take the block
path instead. This contrast is the actual test:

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

## 11. Text selection (f-200)

The preview is read-only but its text must still be selectable, so a snippet can be copied out of the
rendered document rather than hunted down in the source pane. Drag across this paragraph and press
**⌘C** — the clipboard should hold what you highlighted.

What to expect, and why:

- Selection **stops at block boundaries**. MarkdownUI renders text into one `Text` per block (one per
  *cell* in a table), and SwiftUI selection never spans two `Text` views. So a drag from this paragraph
  into the next one selects only the paragraph it started in. There is no select-all-and-copy for the
  whole document; that would mean abandoning MarkdownUI for a single NSTextView.
- **Links still click.** [This link to ../../AGENTS.md](../../AGENTS.md) must still open on a plain
  click — inline links are a `Text` attribute, not a gesture, so selection doesn't shadow them.
- **Code blocks** are selectable too, but they sit in a horizontally scrolling box, and a drag inside
  one does not auto-scroll it — a line wider than the box can't be dragged over in full:

  ```swift
  let aVeryLongLineThatOverflowsTheCodeBlockHorizontally = "drag to the right edge and note it does not scroll"
  ```

- **Image-only paragraphs** hold no text at all (a lone image renders through `ImageView`, several
  through `ImageFlow`), so there is nothing to select in case 1 or 2 above. That's expected, not a
  regression.
