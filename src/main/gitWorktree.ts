import { constants } from 'node:fs'
import { access, mkdir, readdir, readFile, readlink, realpath, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { GitWriteOutcome } from '../shared/gitNetwork.ts'
import type { ExistingWorktreeEntry, ExistingWorktreesResult } from '../shared/gitWorktree.ts'
import { isWithin } from '../shared/filePath.ts'
import { firstNonEmptyLine, type GhCliOutcome } from '../shared/githubCliResult.ts'
import { script } from '../shared/remoteShell.ts'
import { singleQuoted } from '../shared/shellQuoting.ts'
import { workspaceCommandLine } from '../shared/worktreePullRequest.ts'
import { NO_WORKING_DIRECTORY, runCli, type RunCliOptions } from './cli.ts'
import type { Spawn } from './externalApps.ts'
import { gitFailureMessage, runGit } from './git.ts'

/**
 * The git layer for worktrees. Decides no policy: it runs the commands, reports what happened,
 * and parses `worktree list --porcelain`.
 *
 * `addWorktree`/`renameBranch` mutate the repo, so callers must serialize them on `git.ts`'s
 * `gitQueue`; `removeWorktree` is the exception `queuedWorktreeGit` explains. This module just runs
 * the command it is asked for.
 */

/** Remove the container directory (`worktreeContainer`'s) if it's empty, else leave it alone. */
async function removeContainerIfEmpty(container: string): Promise<void> {
  try {
    const entries = await readdir(container)
    if (entries.length === 0) await rmdir(container)
  } catch {
    // Nothing to clean up: the container was never made, or isn't empty, or is already gone.
  }
}

/**
 * The environment that turns off every hook named in config (`hook.<name>.command`, git 2.54), which
 * `core.hooksPath` does not cover. `keys` is git's null-separated list of them. Not `-c`: it cuts a
 * name that holds `=` short, and misses the hook.
 */
function configHooksOff(keys: Buffer): NodeJS.ProcessEnv {
  // A name may hold dots, so it ends at the last one.
  const names = new Set(
    keys
      .toString('utf8')
      .split('\0')
      .flatMap((key) => /^hook\.(.*)\.[^.]+$/su.exec(key)?.[1] ?? []),
  )
  // Numbered after the entries Steward inherited, or these would replace them.
  let count = Number(process.env['GIT_CONFIG_COUNT']) || 0
  const env: NodeJS.ProcessEnv = {}
  for (const name of names) {
    env[`GIT_CONFIG_KEY_${count}`] = `hook.${name}.enabled`
    env[`GIT_CONFIG_VALUE_${count}`] = 'false'
    count += 1
  }
  if (names.size > 0) env['GIT_CONFIG_COUNT'] = String(count)
  return env
}

/**
 * Create a worktree at `worktreePath` on `branch`, from the repo at `repo`. `newBranch` (default
 * true) runs `git worktree add -b <branch> <path>` — `branch` must not already exist. `false` runs
 * `git worktree add <path> <branch>`, attaching to a branch that already exists — one that
 * outlived the worktree it was created for. The container directory is made
 * first, with its intermediate directories, since git makes the leaf but not necessarily a missing
 * parent.
 *
 * On failure the container is removed again, but only if it's still empty — so a repeatedly failing
 * "+" (an unborn HEAD in a fresh `git init`) leaves nothing behind, while a container already holding
 * other worktrees is never touched.
 */
export async function addWorktree(
  branch: string,
  worktreePath: string,
  repo: string,
  newBranch = true,
): Promise<GitWriteOutcome> {
  // No hooks: an agent account that can write the repository's hooks would have them run as this account.
  const hooks = await runGit(['config', '--null', '--name-only', '--get-regexp', '^hook\\.'], repo)
  // Git exits 1 when no key matches. After any other failure, a hook may be there that stays on.
  const hooksFailure = hooks.status === 1 ? null : gitFailureMessage(hooks, 'Could not read the hooks in the git config')
  if (hooksFailure !== null) return { ok: false, message: hooksFailure }

  const container = dirname(worktreePath)
  await mkdir(container, { recursive: true }).catch(() => undefined)
  const noHookFiles = ['-c', 'core.hooksPath=/dev/null']
  const args = newBranch
    ? [...noHookFiles, 'worktree', 'add', '-b', branch, worktreePath]
    : [...noHookFiles, 'worktree', 'add', worktreePath, branch]
  const result = await runGit(args, repo, { env: configHooksOff(hooks.stdout) })
  const message = gitFailureMessage(result, 'Could not create worktree')
  if (message !== null) {
    await removeContainerIfEmpty(container)
    return { ok: false, message }
  }
  return { ok: true }
}

/**
 * `<gh> pr checkout <number>` (`GitWorktreeService.pullRequestCheckoutCommand`). No `--branch`, so
 * `gh` names the local branch after the PR's own head ref. It runs through a shell: `number` is typed
 * `number` so it can carry no metacharacter, and `gh` is the workspace's trusted tool word,
 * interpolated unquoted so an alias like `ghe` resolves.
 *
 * With a `repository` the argument is the pull request's URL: given only a number, `gh` picks a base
 * repository from the clone's remotes, and could check out another one's pull request with the same
 * number. `validateNewWorktreeSource` keeps shell metacharacters out of it.
 */
export function pullRequestCheckoutCommand(number: number, gh = 'gh', repository: string | null = null): string {
  return `${gh} pr checkout ${repository === null ? number : `https://github.com/${repository}/pull/${number}`}`
}

/** The message for a failed `gh pr checkout`, or `null` when it succeeded. */
export function pullRequestCheckoutFailure(number: number, result: GhCliOutcome): string | null {
  if (result.timedOut) return `Could not check out PR #${number}: gh timed out.`
  if (result.status === null) return `Could not check out PR #${number}: could not launch gh.`
  if (result.status === 0) return null
  const detail = firstNonEmptyLine(result.stderr) ?? 'gh pr checkout exited with an error.'
  return `Could not check out PR #${number}:\n${detail}`
}

/**
 * Create a worktree at `worktreePath` (the `pr-<n>` folder) that checks out pull request `number`
 * (`GitWorktreeService.addPullRequestWorktree`). Two steps: `git worktree add --detach` makes the
 * worktree at the current commit without a branch and without moving the main checkout, then
 * `gh pr checkout` inside it fetches the PR and switches to its head branch — `gh` rather than a raw
 * `git fetch pull/N/head`, so a fork's PR resolves and the branch is set up to push back.
 *
 * `git worktree add` always runs Mac-side: it is local file surgery the Mac-side panes must read.
 * `gh` runs where every other `gh` call runs, prefixed into the VM for a remote workspace and rooted
 * at the worktree's VM path, so the PR is fetched with that machine's account. If the `gh` step fails
 * the new worktree is force-removed, so no half-checked-out folder is left behind.
 */
export async function addPullRequestWorktree(
  number: number,
  worktreePath: string,
  repo: string,
  gh: string,
  remoteCommand: string | null,
  repository: string | null,
  options: RunCliOptions = {},
): Promise<GitWriteOutcome> {
  const container = dirname(worktreePath)
  await mkdir(container, { recursive: true }).catch(() => undefined)
  const added = await runGit(['worktree', 'add', '--detach', worktreePath], repo)
  const addFailure = gitFailureMessage(added, 'Could not create worktree')
  if (addFailure !== null) {
    await removeContainerIfEmpty(container)
    return { ok: false, message: addFailure }
  }

  const line = workspaceCommandLine(pullRequestCheckoutCommand(number, gh, repository), remoteCommand, worktreePath)
  const failure = pullRequestCheckoutFailure(number, await runCli(line, worktreePath, options))
  if (failure === null) return { ok: true }
  await removeWorktree(worktreePath, repo, true)
  await removeContainerIfEmpty(container)
  return { ok: false, message: failure }
}

/** A remove deletes every file in the worktree; one holding a JS monorepo's `node_modules` takes
 *  minutes, far past `runGit`'s 30 s default. */
export const REMOVE_TIMEOUT_MS = 10 * 60_000

/**
 * Remove the worktree at `worktreePath` (`git worktree remove [--force] <path>`, run in `repo`).
 * Without `force` (the default) git refuses a worktree with uncommitted or untracked changes, and
 * that refusal comes back as `{ ok: false, message }` — the answer to show the user, not an error to
 * swallow. `force: true` is for the archive auto-purge and the error alert's Force Delete,
 * discarding whatever is there.
 *
 * A worktree folder owned by another account (a sandbox agent's) is removed as that account, via
 * `runGit`'s `runAsUid`. If sudo refuses, or the owner is this account, a folder this account can't
 * empty stops the remove before git runs. `ownUid` is a test seam.
 */
export async function removeWorktree(
  worktreePath: string,
  repo: string,
  force = false,
  ownUid = process.getuid?.(),
): Promise<GitWriteOutcome> {
  const args = force ? ['worktree', 'remove', '--force', worktreePath] : ['worktree', 'remove', worktreePath]
  const owner = (await stat(worktreePath).catch(() => null))?.uid

  // A sandbox account's worktree holds folders only it can empty (pnpm makes them without the
  // inherited ACL). Git deletes its record even when the folder delete fails, so a remove as the
  // wrong account leaves an orphan folder that every later remove refuses as "not a working tree".
  if (owner !== undefined && ownUid !== undefined && owner !== ownUid) {
    const asOwner = await runRemove(args, worktreePath, repo, force, owner)
    if (asOwner.ok || !asOwner.sudoRefused) return asOwner.outcome
  }

  if (owner !== undefined) {
    const blocked = await firstUndeletable(worktreePath)
    if (blocked !== null) {
      return {
        ok: false,
        message: `Could not remove worktree: this account can't delete ${blocked}, so nothing was removed.`,
      }
    }
  }
  return (await runRemove(args, worktreePath, repo, force)).outcome
}

async function runRemove(
  args: readonly string[],
  worktreePath: string,
  repo: string,
  force: boolean,
  runAsUid?: number,
): Promise<{ ok: boolean; sudoRefused: boolean; outcome: GitWriteOutcome }> {
  const options = { timeoutMs: REMOVE_TIMEOUT_MS, ...(runAsUid === undefined ? {} : { runAsUid }) }
  // `spawn` throws, rather than failing the launch, where sudo itself is forbidden (an agent sandbox).
  const result = await runGit(args, repo, options).catch((error: unknown) => {
    if (runAsUid === undefined) throw error
    return null
  })
  if (result === null) return { ok: false, sudoRefused: true, outcome: { ok: false, message: 'Could not run sudo.' } }
  const message = gitFailureMessage(result, 'Could not remove worktree')
  if (message === null) return { ok: true, sudoRefused: false, outcome: { ok: true } }
  const sudoRefused =
    runAsUid !== undefined &&
    ((result.status === null && !result.timedOut) || result.stderr.toString('utf8').startsWith('sudo:'))
  if (force && (await restoreDotGit(worktreePath, repo))) {
    const retried = await runGit(args, repo, options)
    if (gitFailureMessage(retried, 'Could not remove worktree') === null) {
      return { ok: true, sudoRefused: false, outcome: { ok: true } }
    }
  }
  const orphan = /is not a working tree/.test(message) && (await exists(worktreePath))
  return {
    ok: false,
    sudoRefused,
    outcome: {
      ok: false,
      message: orphan
        ? `Could not remove worktree: git no longer knows ${worktreePath} as a worktree. If an earlier ` +
          'remove left it behind, delete the folder by hand.'
        : message,
    },
  }
}

/**
 * The first path under `root` (or `root` itself) that this account can't delete: a folder it can't
 * list and write into, which leaves its entries stuck. Symlinks are not followed. `null` when all is clear.
 */
async function firstUndeletable(root: string): Promise<string | null> {
  const writable = (path: string): Promise<boolean> =>
    access(path, constants.R_OK | constants.W_OK | constants.X_OK).then(
      () => true,
      () => false,
    )
  if (!(await writable(dirname(root)))) return root
  let level = [root]
  while (level.length > 0) {
    const checks = await Promise.all(level.map(async (dir) => ((await writable(dir)) ? null : dir)))
    const blocked = checks.find((dir) => dir !== null)
    if (blocked !== undefined && blocked !== null) return blocked
    const children = await Promise.all(
      level.map(async (dir) =>
        (await readdir(dir, { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(dir, entry.name)),
      ),
    )
    level = children.flat()
  }
  return null
}

/**
 * The real path of the `.git` folder that `path`'s repository and all its worktrees share, or `null`
 * when git fails there. Real, so a relative record resolves from where git resolves it, and two
 * paths through different symlinks compare equal.
 */
async function gitCommonDir(path: string): Promise<string | null> {
  const common = await runGit(['rev-parse', '--git-common-dir'], path)
  if (common.status !== 0) return null
  return realpath(resolve(path, common.stdout.toString('utf8').trim())).catch(() => null)
}

/** Far above any real path's count; only a symlink loop reaches it. */
const MAX_SPELLINGS = 200

/**
 * `path` as written, and again for each symlink on the way, one hop at a time. Two spellings of one
 * place then meet even when a folder between them is gone or was swapped for a symlink. `null` when
 * the symlinks loop.
 */
async function spellings(path: string): Promise<readonly string[] | null> {
  const found = new Set([path])
  // Not a snapshot: a spelling found here is itself walked.
  for (const spelling of found) {
    if (found.size > MAX_SPELLINGS) return null
    for (let ancestor = spelling; dirname(ancestor) !== ancestor; ancestor = dirname(ancestor)) {
      const rest = relative(ancestor, spelling)
      const link = await readlink(ancestor).catch(() => null)
      if (link !== null) found.add(join(resolve(dirname(ancestor), link), rest))
      const real = await realpath(ancestor).catch(() => null)
      if (real !== null) found.add(join(real, rest))
    }
  }
  return [...found]
}

/** The nearest `.git`, file or folder, at or above `path`. */
async function nearestDotGit(path: string): Promise<string | null> {
  for (let folder = path; ; folder = dirname(folder)) {
    if (await exists(join(folder, '.git'))) return join(folder, '.git')
    if (dirname(folder) === folder) return null
  }
}

/** The git folder that a `.git` *file* names, unresolved; `null` for a `.git` folder. */
async function writtenGitDir(dotGit: string): Promise<string | null> {
  // Only a regular file: reading a named pipe would hold one of Node's few file threads for good.
  const isFile = await stat(dotGit).then((entry) => entry.isFile(), () => false)
  if (!isFile) return null
  const named = valueAfter((await readFile(dotGit, 'utf8').catch(() => '')).trim(), 'gitdir: ')
  return named === null ? null : resolve(dirname(dotGit), named)
}

/** Where `path`'s git data is, read without git, which would run there under an agent's config. */
async function gitDirWithoutGit(path: string): Promise<string | null> {
  const dotGit = await nearestDotGit(path)
  if (dotGit === null) return null
  return (await writtenGitDir(dotGit)) ?? realpath(dotGit).catch(() => null)
}

/** `fallback` when the file or folder is not there; any other failure throws. */
function orIfMissing<T>(fallback: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fallback
    throw error
  }
}

/**
 * Whether git cannot name, from `repo`, every folder that may write its git data. Submodules keep
 * theirs in other repositories, a git folder not named `.git` does not say where its main worktree
 * is, and a relative worktree record names another folder once its `.git` is moved.
 */
async function hasUnlistedFolders(repo: string, commonDir: string, gitDir: string | null): Promise<boolean> {
  if (basename(commonDir) !== '.git') return true
  if (await exists(join(commonDir, 'modules'))) return true
  if (gitDir !== null && (await exists(join(gitDir, 'modules')))) return true
  const index = await runGit(['ls-files', '--stage', '-z', '--', ':/'], repo)
  // 160000 is the mode of a submodule's entry.
  if (index.status !== 0 || /(?:^|\0)160000 /u.test(index.stdout.toString('latin1'))) return true
  const records = join(commonDir, 'worktrees')
  try {
    for (const id of await readdir(records).catch(orIfMissing([]))) {
      const named = await readFile(join(records, id, 'gitdir'), 'utf8').catch(orIfMissing(null))
      if (named !== null && !isAbsolute(named)) return true
    }
  } catch {
    // Git leaves a record it cannot read out of its list without a word.
    return true
  }
  return false
}

/**
 * Whether any of `paths` is inside `repo`'s repository or holds it: its `.git` folder, its main
 * worktree or a linked one. An agent account may own `paths`, and could delete, move or replace the
 * `.git` there to look unrelated, so what is found in them can only add a yes. Answers yes when git
 * fails, and where `hasUnlistedFolders`.
 */
export async function overlapsRepository(repo: string, paths: readonly string[]): Promise<boolean> {
  const [commonDir, list, gitDir] = await Promise.all([
    gitCommonDir(repo),
    runGit(['worktree', 'list', '--porcelain', '-z'], repo),
    nearestDotGit(repo).then((dotGit) => (dotGit === null ? null : writtenGitDir(dotGit))),
  ])
  if (commonDir === null || list.status !== 0) return true
  if (await hasUnlistedFolders(repo, commonDir, gitDir)) return true
  // Prunable records count too: the folder is gone, but its agent may have written the shared `.git`.
  const listed = list.stdout
    .toString('utf8')
    .split('\0')
    .flatMap((line) => valueAfter(line, 'worktree ') ?? [])
  // `<main>/.git/worktrees/<id>` as written: git reports a moved and symlinked `.git` only where it is now.
  const main = gitDir === null ? [] : [dirname(dirname(dirname(gitDir)))]
  const theirGitDirs = (await Promise.all(paths.map(gitDirWithoutGit))).filter((path) => path !== null)
  const folders = await Promise.all([repo, ...main, ...listed].map(spellings))
  const candidates = await Promise.all([...paths, ...theirGitDirs].map(spellings))
  return candidates.some((ours) =>
    folders.some(
      (theirs) =>
        ours === null ||
        theirs === null ||
        ours.some((path) => theirs.some((folder) => isWithin(path, folder) || isWithin(folder, path))),
    ),
  )
}

/**
 * A remove killed partway can take the worktree's `.git` file before the rest of the folder, and
 * git then refuses every later `remove --force` of it ("'<path>/.git' does not exist"). This writes
 * the file back from the worktree's own record in `<common-dir>/worktrees/`, so the retried remove
 * has git delete the folder and only that record. Nothing is written unless a record names this
 * exact path, and never for a locked worktree, which git keeps on purpose. A folder made anew at a
 * dead worktree's path is deleted with it — the same promise the archive's deadline already made.
 */
async function restoreDotGit(worktreePath: string, repo: string): Promise<boolean> {
  const resolved = await realpath(worktreePath).catch(() => null)
  if (resolved === null) return false
  const dotGit = join(resolved, '.git')
  if (await exists(dotGit)) return false
  const commonDir = await gitCommonDir(repo)
  if (commonDir === null) return false
  const records = join(commonDir, 'worktrees')
  for (const id of await readdir(records).catch(() => [])) {
    const record = join(records, id)
    const gitdir = await readFile(join(record, 'gitdir'), 'utf8').catch(() => null)
    if (gitdir === null) continue
    // Resolved rather than compared as text: git stores the path in the case it was given, and
    // relative to the record under `worktree.useRelativePaths`.
    const named = resolve(record, gitdir.trim())
    if (basename(named) !== '.git' || (await realpath(dirname(named)).catch(() => null)) !== resolved) continue
    if (await exists(join(record, 'locked'))) return false
    try {
      await writeFile(dotGit, `gitdir: ${record}\n`, { flag: 'wx' })
      return true
    } catch {
      return false
    }
  }
  return false
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

/**
 * Whether the worktree at `worktreePath` has any staged, unstaged, or untracked change
 * (`git --no-optional-locks status --porcelain` prints at least one line). `--no-optional-locks` so
 * the check can't rewrite `.git/index` and wake the workspace's own FSEvents watcher. A launch
 * failure or non-zero exit reads as clean (`false`) — the caller only uses this to decide whether to
 * warn, never to decide whether to lose data.
 */
export async function hasUncommittedChanges(worktreePath: string): Promise<boolean> {
  const result = await runGit(['--no-optional-locks', 'status', '--porcelain'], worktreePath)
  if (result.status !== 0) return false
  return result.stdout.toString('utf8').trim().length > 0
}

/** The short names of every local branch in `repo` (`refs/heads`). A launch failure or non-zero exit yields an empty set. */
export async function existingBranchNames(repo: string): Promise<ReadonlySet<string>> {
  const result = await runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], repo)
  if (result.status !== 0) return new Set()
  const names = result.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
  return new Set(names)
}

/**
 * Rename the branch `oldName` to `newName` in `repo` (`git branch -m`). Guarded before shelling out:
 * an empty (once trimmed) name, an unchanged name, or a name that collides with an existing local
 * branch is refused with a friendly message rather than relying on git's own wording. Anything git
 * itself rejects (an invalid ref name) still comes back as `{ ok: false }` carrying git's message.
 */
export async function renameBranch(oldName: string, newName: string, repo: string): Promise<GitWriteOutcome> {
  const trimmed = newName.trim()
  if (trimmed === '') return { ok: false, message: "The branch name can't be empty." }
  if (trimmed === oldName) return { ok: true }
  const existing = await existingBranchNames(repo)
  if (existing.has(trimmed)) return { ok: false, message: `A branch named "${trimmed}" already exists.` }
  const result = await runGit(['branch', '-m', oldName, trimmed], repo)
  const message = gitFailureMessage(result, 'Could not rename branch')
  return message === null ? { ok: true } : { ok: false, message }
}

/**
 * The outcome of reading a worktree's checked-out branch. A caller that *caches* the answer (a
 * branch label cache) needs "there is no branch" and "I couldn't find out" kept apart: a definitive
 * answer clears a stale entry, an unreadable one keeps it.
 */
export type BranchRead =
  | { readonly type: 'found'; readonly branch: string }
  /** git answered and had no branch to name (detached HEAD), or the worktree's directory is gone. */
  | { readonly type: 'absent' }
  /** git couldn't be launched while the directory is still there — unknown this tick, not gone. */
  | { readonly type: 'failed' }

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * The branch checked out in the worktree at `worktreePath` (`git symbolic-ref --short HEAD`), as the
 * three-way `BranchRead`. A non-zero exit is git *answering* — a definitive "no branch" (detached
 * HEAD, mid-rebase, a checked-out tag). Only a launch failure is transient, and only while the
 * worktree directory still exists: a launch failure against a directory that's gone (a
 * `git worktree remove` run in a terminal, an unmounted volume) is `absent`, not `failed` — otherwise
 * a removed worktree would pin its last-known branch for the life of the process.
 */
export async function readBranch(worktreePath: string): Promise<BranchRead> {
  const result = await runGit(['symbolic-ref', '--short', 'HEAD'], worktreePath)
  if (result.status === null) {
    return (await isDirectory(worktreePath)) ? { type: 'failed' } : { type: 'absent' }
  }
  if (result.status !== 0) return { type: 'absent' }
  const name = result.stdout.toString('utf8').trim()
  return name === '' ? { type: 'absent' } : { type: 'found', branch: name }
}

/**
 * The short name of the branch checked out at `worktreePath`, or `null` when there's none — a
 * detached HEAD, or a launch/parse failure. For a one-shot caller (a rename guard) that acts on the
 * branch once rather than caching it; `readBranch` keeps the two `null` cases apart for one that does.
 */
export async function currentBranch(worktreePath: string): Promise<string | null> {
  const read = await readBranch(worktreePath)
  return read.type === 'found' ? read.branch : null
}


function valueAfter(line: string, prefix: string): string | null {
  return line.startsWith(prefix) ? line.slice(prefix.length) : null
}

/**
 * Parse `git worktree list --porcelain` output into the worktrees that aren't `resolvedRepoPath`
 * itself. Pure — no filesystem, no git — so it's tested with fixture text alone. `resolvedRepoPath`
 * is taken pre-resolved: git already reports each worktree's path symlink-resolved, so the only
 * path needing a `realpath` before comparison is the repo path the caller hands in, which may
 * only be tilde-expanded.
 *
 * Records are blank-line separated. In order:
 *
 * 1. A record with no `worktree ` line is discarded before anything else — a stray blank line
 *    (however it got there) must not shift the records and cost the main worktree its slot, which
 *    would leave the repo itself in the list.
 * 2. The first record is dropped — the main worktree is always first.
 * 3. `bare` and `prunable` records are skipped (no directory to open). `locked` records are kept: a
 *    lock stops git removing a worktree, not the user working in it.
 * 4. Every remaining record whose path matches `resolvedRepoPath` is dropped, not only the first —
 *    the command may have run *in* a linked worktree added to the sidebar as a top-level workspace,
 *    where git still lists the main repo first and the caller's own directory somewhere after it.
 */
export function parseWorktreeList(output: string, resolvedRepoPath: string): readonly ExistingWorktreeEntry[] {
  const records = output
    .split('\n\n')
    .map((record) => record.split('\n').filter((line) => line.length > 0))
    .filter((record) => record.some((line) => line.startsWith('worktree ')))

  return records.slice(1).flatMap((record): ExistingWorktreeEntry[] => {
    let path: string | null = null
    let branch: string | null = null
    for (const line of record) {
      if (line === 'bare' || line.startsWith('prunable')) return []
      const worktreeValue = valueAfter(line, 'worktree ')
      if (worktreeValue !== null) path = worktreeValue
      const branchValue = valueAfter(line, 'branch ')
      if (branchValue !== null) branch = valueAfter(branchValue, 'refs/heads/') ?? branchValue
    }
    if (path === null || path === resolvedRepoPath) return []
    return [{ path, branch }]
  })
}

/**
 * The worktrees of `repo` other than `repo` itself, for an Existing tab: a worktree made in a
 * terminal, or left behind when its sidebar row was deleted, can be adopted instead of re-created.
 *
 * A failure is `{ type: 'unavailable' }`, never an empty list — "there's nothing left to open" and
 * "git couldn't answer" mean opposite things to the reader.
 */
export async function existingWorktrees(repo: string): Promise<ExistingWorktreesResult> {
  const result = await runGit(['worktree', 'list', '--porcelain'], repo)
  const message = gitFailureMessage(result, 'Could not list worktrees')
  if (message !== null) return { type: 'unavailable', message }
  const resolvedRepo = await realpath(repo).catch(() => repo)
  const worktrees = parseWorktreeList(result.stdout.toString('utf8'), resolvedRepo)
  return { type: 'worktrees', worktrees }
}

/**
 * The remote bridge probe (f-244): whether the Mac's bridge path for a remote workspace also
 * resolves *inside* its VM — the precondition for creating a worktree there, since
 * `git worktree add` writes absolute Mac paths into the worktree's `.git` and the repo's
 * `.git/worktrees/<name>/gitdir`, and the VM's git reads those same files. It resolves exactly
 * when the VM carries `/Users/<user>/OrbStack/<machine>` as a symlink to `/`
 * (`remoteShell.ts`'s `bridgeRoot`). Ported from `GitWorktreeService.swift:76-152`.
 */

/**
 * What the far side echoes for each answer. Distinctive enough not to collide with shell chatter,
 * and neither is a substring of the other. Shared by the script and its reader so they can't drift.
 */
const BRIDGE_READY_TOKEN = 'steward-bridge-ok'
const BRIDGE_MISSING_TOKEN = 'steward-bridge-absent'

/**
 * The far-side script that answers whether the repo at `macPath` is visible inside the remote
 * machine. Pure, so both the quoting and the shape are unit-testable.
 *
 * It answers on **stdout** and lets the exit status fall where it may, because the status can't
 * carry the answer: `orb` exits 1 for a machine that doesn't exist, which is the same 1 a false
 * `test` produces — so a status-based reading tells a user whose VM was renamed to go create a
 * symlink that already exists. A token that only the far side can print has no such ambiguity: no
 * token at all means the script never ran.
 *
 * What it looks for is the repo's `.git`, not merely a directory at `macPath`: that proves the far
 * side is seeing *this repository* through the symlink, where a bare directory test also passes for
 * a half-done setup (the `sudo mkdir -p` run with the full path, so the machine holds a real, empty
 * `…/OrbStack/<machine>/…` tree and no symlink at all).
 *
 * `macPath/.git` is single-quoted, so a path carrying a quote or a space can't break out of the
 * script.
 */
export function bridgeProbeCommand(macPath: string): string {
  const gitPath = singleQuoted(join(macPath, '.git'))
  return `if test -e ${gitPath}; then echo ${BRIDGE_READY_TOKEN}; else echo ${BRIDGE_MISSING_TOKEN}; fi`
}

/** Three-valued outcome of a bridge probe run. */
export type BridgeProbe =
  | { readonly type: 'ready' }
  | { readonly type: 'missing' }
  /** The probe never got an answer, so naming the symlink would be a guess — and a misleading one
   *  for a machine that's asleep, renamed, or gone. `detail` is the far side's own first line of
   *  stderr, when there was one. */
  | { readonly type: 'unreachable'; readonly detail: string | null }

/** The outcome of spawning the probe's login shell: a completed run's exit status (unused by the
 *  classifier — the status can't carry the answer) plus its captured streams, or `status: null` for
 *  a launch failure or a timeout kill. */
export interface BridgeProbeRun {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * Read a probe run's answer. Split out from `remoteBridgeProbe` so the classification is testable
 * without a machine to talk to.
 *
 * Matched against whole *lines*, trimmed — a line that merely contains a token isn't an answer. The
 * probe's own command line carries both tokens, so a login shell that echoes what it runs (a
 * `preexec` hook, a wrapper) would otherwise hand back `ready`, the one answer that lets a broken
 * worktree be created, off nothing but shell chatter. The refusing token is checked first for the
 * same reason: ambiguity has to land on the refusing side.
 */
export function bridgeProbeResult(run: BridgeProbeRun): BridgeProbe {
  if (run.status === null) return { type: 'unreachable', detail: null }
  const lines = run.stdout.split('\n').map((line) => line.trim())
  if (lines.includes(BRIDGE_MISSING_TOKEN)) return { type: 'missing' }
  if (lines.includes(BRIDGE_READY_TOKEN)) return { type: 'ready' }
  return { type: 'unreachable', detail: firstNonEmptyLine(run.stderr) }
}

/**
 * Run the bridge probe for the Mac-side path `macPath` against the machine `remote` points at.
 * Goes through the shared CLI runner (`cli.ts`) like every other external-tool launch, so it pays
 * the same login shell, the same 30s timeout — generous, since it only trips on a genuinely stuck
 * machine, not a merely slow one — and the same concurrency slot.
 *
 * It builds its own remote line with `script(...)` rather than `rooted(...)`: the probe runs a
 * shell *script*, and `rooted`'s `exec` before an `if` is a syntax error.
 *
 * It runs with **no `cwd`**, alone among the runner's callers. OrbStack unmounts
 * `~/OrbStack/<machine>/…` while the machine is stopped — one of the two states this probe exists
 * to tell apart — so `macPath` is exactly the directory that has gone missing. Handing it to
 * `spawn` would fail the launch with `ENOENT` before `orb` ever ran, and the refusal the user reads
 * would lose the far side's own explanation of why. `macPath` is passed as `attributedTo` instead,
 * so the entry still files under the workspace whose "+" was clicked.
 *
 * Costs one login-shell spawn before every worktree creation of a remote workspace, so a wedged
 * machine leaves the row's "+" spinning until the timeout.
 *
 * `spawnFn` is injected so no test ever spawns a real shell.
 */
export async function remoteBridgeProbe(macPath: string, remote: string, spawnFn?: Spawn): Promise<BridgeProbe> {
  const line = script(bridgeProbeCommand(macPath), remote)
  return bridgeProbeResult(await runCli(line, NO_WORKING_DIRECTORY, { attributedTo: macPath, spawn: spawnFn }))
}

const REFUSAL_PREFIX = "Can't create a worktree of "

/**
 * `parent.expandedPath` isn't an OrbStack bridge path at all, so no probe can run — there is no
 * symlink that would make one resolve. Verbatim from `WorktreeCoordinator.swift:538-543`.
 */
export function notABridgePathMessage(parentName: string, expandedPath: string, remote: string): string {
  return (
    `${REFUSAL_PREFIX}${parentName}: its path (${expandedPath}) isn't an OrbStack bridge path, so the ` +
    `worktree git creates here has no counterpart inside ${remote}. Point the workspace ` +
    `at the machine's bridge path (~/OrbStack/<machine>/…) instead.`
  )
}

/**
 * The probe answered `missing`: `bridge` doesn't resolve inside `remote`, so the two commands that
 * fix it, one per line, ready to paste into a root shell. Both paths are single-quoted — they're
 * meant to be pasted, and a path with a space would otherwise read as two arguments and make `ln`
 * do something else entirely. Verbatim from `WorktreeCoordinator.swift:546-556`.
 */
export function bridgeMissingMessage(parentName: string, bridge: string, remote: string): string {
  return (
    `${REFUSAL_PREFIX}${parentName}: ${bridge} doesn't resolve inside ${remote}, so git's worktree links — ` +
    `written with this Mac's paths — would be dead there. Run this once in the VM, then ` +
    `try again:\n` +
    `sudo mkdir -p ${singleQuoted(dirname(bridge))}\n` +
    `sudo ln -sfn / ${singleQuoted(bridge)}`
  )
}

/**
 * The probe answered `unreachable`: the machine never answered, so naming the symlink would be a
 * guess — and a misleading one for a machine that's asleep, renamed, or gone, which has nothing
 * wrong with its symlink. Never mentions `ln -sfn` for that reason. Verbatim from
 * `WorktreeCoordinator.swift:557-562`.
 */
export function bridgeUnreachableMessage(parentName: string, bridge: string, remote: string, detail: string | null): string {
  return (
    `${REFUSAL_PREFIX}${parentName}: couldn't check whether ${bridge} resolves inside ${remote} — the machine ` +
    `didn't answer. Is it running, and is the remote command on your PATH?` +
    (detail !== null ? `\n${detail}` : '')
  )
}
