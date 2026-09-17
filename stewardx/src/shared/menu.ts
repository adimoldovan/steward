/**
 * The renderer's menu-command channels — `src/main/menu.ts`'s counterpart, split out to
 * `src/shared/` (ruling P4-R6) because the renderer imports it directly, through the preload
 * bridge.
 */
export type MenuChannel =
  | 'menu:selectPrevious'
  | 'menu:selectNext'
  | 'menu:focusClaude'
  | 'menu:focusShell'
  | 'menu:save'
  | 'menu:closeTab'
  | 'menu:toggleFileTree'
  | 'menu:toggleWordWrap'
  | 'menu:addWorkspace'
  | 'menu:openSettings'
  | 'menu:reimportFromSteward'
  | 'menu:showArchived'
  | 'menu:restart'
  /** Not a menu item: main forwards ⌘L from a browser guest, which would otherwise swallow it. */
  | 'menu:focusAddressBar'
