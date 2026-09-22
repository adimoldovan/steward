/**
 * The renderer's menu-command channels — `src/main/menu.ts`'s counterpart, split out to
 * `src/shared/` because the renderer imports it directly, through the preload
 * bridge.
 */
export type MenuChannel =
  | 'menu:selectPrevious'
  | 'menu:selectNext'
  | 'menu:focusClaude'
  | 'menu:focusShell'
  | 'menu:save'
  | 'menu:closeTab'
  | 'menu:toggleSidebar'
  | 'menu:toggleFileTree'
  | 'menu:toggleWordWrap'
  | 'menu:addWorkspace'
  | 'menu:worktreesFolder'
  | 'menu:defaultClaudeCommand'
  | 'menu:openSettings'
  | 'menu:showArchived'
  | 'menu:restart'
  /** Not a menu item: main forwards ⌘L from a browser guest, which would otherwise swallow it. */
  | 'menu:focusAddressBar'
