export type NameStyle = 'attention' | 'running' | 'idle'

/**
 * Ported from `WorkspaceStatus` (survey §8). Attention overrides running; Phase 1 passes empty
 * id sets everywhere, so every row reads idle until Phase 2 fills them in.
 */
export function nameStyle(
  id: string,
  runningWorkspaceIDs: ReadonlySet<string>,
  attentionWorkspaceIDs: ReadonlySet<string>,
): NameStyle {
  if (attentionWorkspaceIDs.has(id)) return 'attention'
  if (runningWorkspaceIDs.has(id)) return 'running'
  return 'idle'
}
