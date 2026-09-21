/**
 * What a terminal pane writes between a dead session's scrollback and a new pty's first output.
 *
 * A pane keeps its output buffer across a respawn, so a fresh shell replays the modes the dead
 * session turned on — and a mode is not a query: it sits outside the renderer's reply-suppression
 * window and simply stays on. A replayed `ESC[?1004h` makes the reader's next click type `ESC[I`
 * into the new shell's line editor; mouse reporting and bracketed paste leak the same way. A view
 * that was never torn down — the pane the reader restarts with ⏎, or one on screen when its
 * workspace is opened again — has no replay at all and the same problem, since it is still the
 * xterm the dead session was setting modes on.
 *
 * What each part is for, since xterm's own handlers rather than the DEC specification decide it:
 *
 * - `ESC 7` (DECSC) pairs with the `1049` below, and is the whole reason it is safe. xterm restores
 *   the cursor for `ESC[?1049l` whether or not the alternate screen was ever active, and with
 *   nothing saved that puts the cursor at the top of the viewport — so the new shell's first line
 *   would land a screenful up, over the scrollback this exists to keep. Saving first makes the
 *   ordinary case restore where the cursor already is. A session that died on the alternate screen
 *   still gets the position its own `ESC[?1049h` saved, because that was saved on the normal buffer.
 * - The private modes are the ones that make a terminal send input unasked — the mouse protocols
 *   (`9`, `1000`, `1002`, `1003`), focus reporting (`1004`) and the SGR mouse encoding (`1006`) —
 *   plus `1049`, which leaves the alternate screen a dead full-screen program was drawing on.
 *   xterm's soft reset touches neither the mouse service nor the buffers, so none of these can go.
 *   The four mouse codes share one `activeProtocol`, so a test can only prove the effect of the
 *   set; `1004` is belt and braces, since the soft reset below clears focus reporting anyway.
 * - `ESC[!p` (DECSTR) covers the rest, and overlaps the list on purpose: it returns focus reporting,
 *   bracketed paste, the application cursor keys, wraparound, the charset, the pending attributes
 *   and the scroll margins to xterm's defaults. The margins matter as much as the modes: a TUI
 *   killed mid-draw leaves an `ESC[…r` region behind for the new shell to run inside. It comes last
 *   because it clears the saved cursor: run before the `1049l`, it would leave that restoring the
 *   top of the viewport, which is the clobber the `ESC 7` is there to prevent.
 *
 * Three things it does not get right, none of them worth code. `restoreCursor` clamps the column to
 * the last one, so a replay whose final byte fills the right margin loses its pending wrap and the
 * character under it: the new session's first character lands on the last column of the replay's
 * last line instead of starting the line below. The second no byte sequence can close — a program
 * that entered the alternate screen with a bare `ESC[?47h` or `ESC[?1047h` saved no cursor for
 * `1049l` to restore, and the `ESC 7` above lands on the alternate buffer's own slot, which the
 * switch back discards, so the line at the top of the viewport is overwritten; terminfo pairs `47h`
 * with an `ESC 7` of its own, so this needs a TUI that writes the sequence by hand. And a 256 KB
 * trim cutting inside this string leaves `replayBoundary` to resume at the next `ESC` — the `1049l`
 * with no save in front of it, or the soft reset alone — so one line again, in a replay whose older
 * mode-sets the same trim has mostly eaten.
 *
 * `test/unit/main/terminalModes.test.ts` holds all of this to a real xterm terminal, which is the
 * only thing that can say whether the bytes do what the paragraphs above claim.
 */
export const MODE_RESET = '\u001b7\u001b[?9;1000;1002;1003;1004;1006;1049l\u001b[!p'
