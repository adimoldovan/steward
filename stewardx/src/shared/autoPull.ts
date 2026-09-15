/**
 * Auto-pull's visible state (`AutoPullStatus.swift`'s enum, f-171), split out to `src/shared/` the
 * way `gitNetwork.ts`'s outcomes are: the policy is `src/main/autoPull.ts`, but the renderer reads
 * this map through the preload bridge.
 *
 * A **missing entry** means "nothing to show" — idle, or cleared by a pull that succeeded or found
 * nothing to pull. A failure is passive here and nowhere else: never an alert (an alert on every
 * window focus would be intolerable).
 */
export type AutoPullStatus = { readonly kind: 'inProgress' } | { readonly kind: 'failed'; readonly message: string }

export type AutoPullStatusMap = Readonly<Record<string, AutoPullStatus>>
