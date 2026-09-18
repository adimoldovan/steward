import { resolvedGroup, type Workspace } from './workspace.ts'

/** A named group's members, or — when `name` is null — a single ungrouped root. Survey §3. */
export interface Section {
  name: string | null
  roots: Workspace[]
}

/**
 * Buckets `roots` into display sections: a group takes the position of its first member and
 * gathers every later member into it, while an ungrouped root stays a section of its own.
 */
export function sections(roots: readonly Workspace[]): Section[] {
  const result: Section[] = []
  const byName = new Map<string, Section>()
  for (const root of roots) {
    const name = resolvedGroup(root)
    if (name === null) {
      result.push({ name: null, roots: [root] })
      continue
    }
    const existing = byName.get(name)
    if (existing) {
      existing.roots.push(root)
    } else {
      const section: Section = { name, roots: [root] }
      byName.set(name, section)
      result.push(section)
    }
  }
  return result
}

export function displayOrder(roots: readonly Workspace[]): Workspace[] {
  return sections(roots).flatMap((section) => section.roots)
}

export function names(roots: readonly Workspace[]): string[] {
  return sections(roots)
    .map((section) => section.name)
    .filter((name): name is string => name !== null)
}

/** The folded-shut group names from `stored`, restricted to `existing` groups. */
export function collapsedNames(
  stored: readonly string[],
  existing: readonly string[],
): Set<string> {
  const existingSet = new Set(existing)
  return new Set(stored.filter((name) => existingSet.has(name)))
}

/** The record to store after folding `name` open or shut: pruned, then sorted. */
export function togglingCollapse(
  name: string,
  stored: readonly string[],
  existing: readonly string[],
): string[] {
  const collapsed = collapsedNames(stored, existing)
  if (collapsed.has(name)) collapsed.delete(name)
  else collapsed.add(name)
  return [...collapsed].sort()
}
