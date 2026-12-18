# Steward

Steward is a command center for AI-assisted projects. Each project opens as a **workspace**: one
window with the AI agent's terminal, a shell, a file browser and a code editor, all rooted at the
project folder. macOS only.

This is a personal project. I build it for my own use, and I may stop work on it at any time. Expect
no support.

Built with Electron, TypeScript, [Monaco](https://microsoft.github.io/monaco-editor/) and
[xterm.js](https://xtermjs.org).

## Run it

```sh
./run.sh               # build and run
npm run install:app    # build a signed app and install it to /Applications
```

`node-pty` compiles at install time, so you need the Xcode command line tools.

`npm run install:app` signs the app, and fails without a code-signing certificate. A free Apple
Development certificate will do: make one in Xcode ▸ Settings ▸ Accounts ▸ Manage Certificates. If
your keychain holds more than one certificate, name the one to use. The build fails if the app it
made has no Team ID:

```sh
CSC_NAME="Apple Development: you@example.com (TEAMID)" npm run install:app
```

## Configuration

All settings live in `~/.config/steward/` (or `$STEWARD_CONFIG_DIR`). The workspace list is
`workspaces.json`. The tasks database is there too, unless you set a [tasks folder](#tasks).

## Keyboard shortcuts

| Keys | Action |
|---|---|
| ⌘N | Add a workspace |
| ⌘, | Steward settings |
| ⌘K | Open or close the command palette |
| ⌘O | Open any workspace by name, including the ones the sidebar filter hides |
| ⌘B | Show or hide the sidebar |
| ⌃⌘[ / ⌃⌘] | Previous / next workspace |
| ⌘2 | Focus the Claude terminal |
| ⌘3 | Focus the shell |
| ⌘S | Save the file |
| ⌘W | Close the file tab; with no tab open, close the window |
| ⇧⌘W | Close the window |
| ⌘L | Focus the address bar of the browser or pull request pane |
| ⇧⏎ | New line in Claude Code without sending the prompt |
| ⌥-drag | Select text in a terminal program that uses the mouse. The selection is copied as you make it |
| ⌘Q | Quit. Asks about unsaved files, then stops every terminal |

A workspace command can have its own shortcut. Set it in the workspace settings.

## Workspaces

- **Add a workspace** with File ▸ Add Workspace… or the button on Home. Home is what the main area
  shows when no workspace is selected. It also holds the app settings and the archived worktrees.
- **Groups.** Right-click a workspace ▸ Group to put it in a collapsible sidebar group, or drag it
  onto a group. Drag a group's header to move the whole group.
- **Order.** Drag a workspace up or down the sidebar, or a worktree among the worktrees of its
  workspace. A row lands directly above the next row you can see, and rows that the filter hides
  keep their order.
- **Details.** Rest the pointer on a worktree row for one second to see what Claude asks or does,
  its branch, pull request, checks and reviewers.
- **Pull request.** A workspace with a pull request opens on its Pull Request tab the first time
  you select it. After that, it opens on the view you left.
- **Commands.** Each workspace command is a tab beside the `zsh` tab, above the shell. The first
  click on a tab runs its command in its own terminal. After that, a click shows the tab, and a
  click on the shown tab runs the command again. The dot is a spinner while the command runs, then
  green when it succeeds or red when it fails. Add commands with the **+**.

### Active, idle and parked

A workspace is **active** when one of its panes runs, **idle** when nothing runs, and **parked**
when you set it aside with the row menu's Park (in a worktree's menu, State ▸ Park). A workspace starts its sessions only when you select
it, so every workspace is idle at launch. There are two exceptions. A worktree that an agent's
handover skill makes starts by itself once its `handover.md` is written. A permanent workspace
starts at launch. The sidebar's filter button shows
or hides each state; parked workspaces are hidden by default.

Check **Permanent** in the row menu (in a worktree's menu, State ▸ Permanent) to keep a workspace running. A permanent workspace starts when
you check it, when Steward starts and when you unarchive it. The idle timeout never stops it, and
you cannot park it. A permanent worktree of a
parked workspace is not parked. A permanent worktree has a pin on its sidebar row.

### Claude status

A row's icon, logo or letter grows and shrinks while Claude works. If macOS Reduce Motion is on, it
has an outline instead. Its name turns yellow when Claude needs an answer from you, and stays yellow
until Claude moves on.

### On Hold

Right-click a worktree ▸ State ▸ **On Hold** when you must wait a long time for it. The worktree moves to the
**On Hold** group below the workspace's other worktrees. Click the group to open or close it. The
group is closed at first, and Steward remembers when you open it. Its name turns yellow when Claude
needs an answer in one of its worktrees.

On Hold is not Park: it does not stop the terminals, and the filter does not hide the group while
its workspace is visible. A worktree has only one of the two. If you set one, Steward clears the other.

## Worktrees

Click the **+** on a workspace row to open the New Worktree sheet. You can start a worktree blank,
from an issue, a Fizzy card, a Linear issue, a pull request or a prompt. ⇧-click the **+** to skip
the sheet and get a worktree with a random name.

- **Git workspace:** the + makes a real `git worktree`. It goes to `<repo>-worktrees/<name>`, or to
  `<folder>/<repo>/<name>` if you set File ▸ Worktrees Folder….
- **Non-git workspace:** the + makes a **plain worktree**. It shares the parent's folder, or a
  folder inside it, but has its own terminals, open files and Claude conversation.
- **Archive command:** set one in the workspace settings, for example `npx wp-env stop`. It runs
  in the worktree's folder before the worktree is archived. Git worktrees copy it from the parent.
  Plain worktrees do not, because they share the parent's folder.

**From an issue or a pull request:** right-click an issue ▸ Implement in New Worktree, or a pull
request ▸ Review in New Worktree. Steward makes the worktree in the background and sends its Claude
`/implement <id>` or `/code-review <number>`. Change both commands in Steward ▸ Settings…; see
[Commands that Steward sends to Claude](#commands-that-steward-sends-to-claude).

## Tasks

The **Tasks** button in the sidebar opens a todo list. Each task has an id (`s-12`), a project (a
workspace), a name, a description and a status: `todo`, `in-progress` or `done`. Click a task to
open it beside the list. Your edits there save by themselves. Right-click a task for the same start actions an issue has: Open in New Worktree, Open in
New Worktree in Background, and Implement in New Worktree, which sends Claude `/implement s-12`.

Agents use the `steward` command line tool. Steward installs it at `bin/steward` in the tasks
folder on each launch. That folder is not on your `PATH`: add it, or call the tool by its full
path. It needs `node` 24.19 or later: the SQLite in some older releases lets a forged journal file
delete another of your files.

```sh
steward task list [--project <name>] [--status <status>] [--json]
steward task show s-12 [--json]
steward task add [--project <name>] --name <text> [--description <text>] [--json]
steward task update s-12 [--project <name>] [--name <text>] [--description <text>] [--status <status>] [--json]
```

Without `--project`, `add` uses the workspace that holds the current folder. A start action on a
`todo` task sets it to `in-progress`.

The tasks folder holds `tasks.db`, a SQLite database, and the tool. It is `~/.config/steward/`
unless you set **Tasks Folder** in Steward ▸ Settings…. Set a shared folder, for example
`/Users/Shared/steward/`, when your agents run as another account. Use a full path. The tool works
when Steward is closed.

Steward does not change file permissions. The shared folder must give the other account, and no
account you do not trust, write access to the folder and to each file made in it. That needs an
inherited ACL: group write access on the folder is not enough, because SQLite makes the database
writable by its owner only. Make the folder and set the ACL **before** you set Tasks Folder:

```sh
mkdir -p <folder>
chmod +a "<account> allow read,write,execute,append,delete,add_file,delete_child,file_inherit,directory_inherit" <folder>
```

Only files made after that command get the access. Tasks do not move when you change the folder.
To bring an old `tasks.db` along, copy it in with `cp`: a copy is a new file and gets the access,
and a file moved in with `mv` does not.

Do not put a shared folder's `bin` on your own `PATH`: the other account can replace the tool
there.

An agent that runs as another account can often write its repository's `.git/config` and hooks
too, and git runs commands those name. Steward turns off `core.fsmonitor` for every git command it
runs. It turns off hooks when the **+** makes a worktree, except from a pull request, so a
`post-checkout` hook does not run there.

Steward does not auto-pull a workspace when its Claude command or the default is not plain `claude`.
The same holds when such a command belongs to another workspace that shares the repository, sits
inside it or holds it. A [remote workspace](#remote-workspaces-orbstack-vms) counts as one with such
a command. While there is any such workspace, Steward also does not auto-pull a submodule, or a
repository that has submodules, a git folder not named `.git`, or worktrees with relative paths.

This does not close every path:

- The auto-pull check compares folders, not permissions. If the agent's account can write other
  repositories too, Steward still auto-pulls those. Examples are repositories in a shared folder, and
  the Mac files that OrbStack shares into a VM by default. To stop that, set the default Claude
  command to the wrapper, or turn auto-pull off for those workspaces.
- Steward reads only the command's text. A shell alias or script named `claude` that runs a wrapper
  gets past the auto-pull check.
- Steward finds a repository's worktrees from the records in its `.git` folder. An agent that edits
  those records can hide a worktree from the check.
- If a repository's `.git` folder is kept outside its main folder, an agent that deletes the link to
  it can hide the main folder from the check.
- The auto-pull check sees only the workspaces you have now. If you delete a wrapped or remote
  workspace, change its command to `claude` or clear its remote command, hooks and config that its
  agent wrote stay in the repository, and the next auto-pull runs them.
- Other keys still run: `filter.*.clean` during a status poll, and `filter.*.smudge` when the **+**
  makes a worktree. So does a hook that an `includeIf` adds only in the new worktree, one whose
  name is not valid UTF-8, or one added to the config after Steward lists the hooks.
- Hooks and `core.sshCommand` still run for the other git actions you start, such as stage, commit,
  rename a branch, fetch, pull, push and make a worktree from a pull request.

Any agent can add a task to any project, and Implement gives the task's text to Claude. Read a task
before you start it.

## The Claude command

Each workspace runs the Claude command in its settings. If it names none, it runs the default from
Steward ▸ Settings… (`claude` if unset). Set the default to a wrapper such as `sv claude` on a
machine where your repositories are sandboxed.

## Commands that Steward sends to Claude

Three features type a command into Claude and submit it. Steward ships no skill or slash command:
each command must exist in your Claude setup. Set your own in Steward ▸ Settings…. A blank field
uses the default.

| Setting | Default | Steward sends | When |
|---|---|---|---|
| Issue Command | `/implement` | the command, a space, and an id | Implement in New Worktree, on an issue, a Fizzy card or a task |
| Pull Request Command | `/code-review` | the command, a space, and the pull request's number | Review in New Worktree |
| Handover Command | `/handover-pickup` | the command only | Claude starts in a worktree that an agent handed over |

**The id.** Your issue command must read these forms: `g-34` is GitHub issue 34, `f-113` is Fizzy
card 113, and `s-12` is Steward task 12. To read a task, the command runs `steward task show s-12`.

**A handover.** An agent hands work over when it does these two things, in this order, while
Steward runs:

1. It makes a worktree of a workspace's repository with `git worktree add`.
2. It writes a file named `handover.md` in the root of that worktree. Git must not track the file.

Steward adds the worktree to the sidebar and waits two minutes for the file. When the file comes,
Steward starts Claude in the worktree and sends the Handover Command. Your command reads
`handover.md` and does the work. Type `off` in the Handover Command field to send nothing; Steward
still adds the worktree and starts Claude.

If the file comes after the two minutes, Steward sends the command when you first select the
worktree. If you select the worktree before the file is there, Steward sends nothing. Steward
forgets a handover when it quits: after a restart it sends nothing.

Steward does not hand over a worktree in a hidden folder or a worktree of a remote workspace.

## Remote workspaces (OrbStack VMs)

Set a **remote command** in a workspace's settings (for example `orb -m dev-vm`) to run Claude, the
shell, `gh` and `fizzy` inside an OrbStack Linux VM. The files stay on the Mac, through the OrbStack
bridge folder (`~/OrbStack/<machine>/…`). Install and sign in to `gh` and `fizzy` inside the VM.

Git worktrees of a remote workspace need this symlink inside the VM, once:

```sh
sudo mkdir -p /Users/<user>/OrbStack
sudo ln -sfn / /Users/<user>/OrbStack/<machine>
```

Steward checks for it and shows these commands if it is missing. Run them again after you rebuild
the VM.

Limits: no auto-pull, no plain worktrees, and the branch menu's Fetch, Pull and Push run on the Mac.
Push and pull from the VM shell instead.

## Activity log

The Activity pane shows every git and CLI command Steward ran for the workspace, with its output.
The log is in `~/.config/steward/activity/`.

## License

[MIT](LICENSE). The licenses of the bundled icon font and libraries are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
