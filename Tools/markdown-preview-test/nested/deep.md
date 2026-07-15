# Nested file — per-file `baseURL` (f-181)

This file lives in `Tools/markdown-preview-test/nested/`, one level deeper than
the main test doc. Open it in the preview to confirm `baseURL` follows the file
being previewed rather than the workspace root.

## Parent-relative image — should render

`![](../images/icon.png)` — reaches back up out of `nested/`.

![Icon from parent's images/](../images/icon.png)

## The ambiguity this resolves — should NOT render

`![](images/icon.png)` is the *same string* that renders fine in the main
README. From **this** file it points at `nested/images/icon.png`, which does not
exist, so it must stay broken. If it renders, resolution is happening against
the wrong base (e.g. the workspace root instead of this file).

![Should be broken](images/icon.png)

## Switching files

With the preview open, click between this file and `../README.md` a few times.
Case 2 in the README and the parent-relative image here should each keep
rendering — that exercises the file-switch path, where `rendered` and the
`baseURL` update together.
