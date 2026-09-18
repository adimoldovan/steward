/**
 * Moves every worker's working directory to the `HOME` sink `vitest.config.ts` makes.
 *
 * A git call that loses its `cwd` runs in Vitest's own directory. Before Phase 11 that was
 * `stewardx/`, one level under the checkout, so a `GIT_CEILING_DIRECTORIES` of the repo root kept
 * git from ever seeing `.git`. The tree then moved to the repo root, where the ceiling cannot help:
 * git checks the current directory itself before it walks up, so `.git` is found no matter what the
 * ceiling says, and a discard test's `git clean -f -d` would act on the developer's real work tree.
 *
 * Standing in the sink restores the guarantee and does not depend on where the checkout sits. The
 * ceiling stays for the same reason it was written — it covers a worker that chdirs back.
 */
process.chdir(process.env.HOME ?? process.cwd())
