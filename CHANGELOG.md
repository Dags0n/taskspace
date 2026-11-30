# Changelog

## 0.6.0

- Notifications say where the session is: the title is the window's folder or workspace and the repo (`alwaysfit › api-mobile-laravel`), or where the task came from and the task (`alwaysfit › login`); the state and the prompt come below.
- macOS: clicking a notification brings the session's VS Code window forward and opens the session, instead of opening Script Editor. Notifications now come from a small Taskspace app (installed in `~/.taskspace/bin`), and macOS asks once whether it may send them. If you say no, or on macOS before 13, they come the old way.
- Clicking a session of another window in the panel also brings that window forward (before, only for tasks).

## 0.5.2

- **Update Default Branch of All Repos** also skips the repos of a parent folder while Claude is working in that folder itself (it may be changing any of them). Sessions in your home folder do not count.
- A session shown as **no activity** (30 min without events) is skipped by the update again: a single long command can also go that long without events. Use **Update skipped…** when it is really stuck. A session the panel no longer shows (24h without events) does not block anything.
- With several sessions in a repo, the skip reason names the most relevant one (live before quiet, in the repo before in its parent folder), so a stuck session never hides a live one.
- **Update skipped…** releases only the sessions you saw in the warning: the other repos keep every check, and a session that starts working in the meantime still blocks.
- An idle notification after you interrupt Claude no longer brings the session back to "working" for a few seconds.
- Parent folder: `@` imports in its `CLAUDE.md` keep working inside tasks (also with spaces in the path), `.claude/CLAUDE.md` comes along too and is kept up to date, a repo opened directly and through its parent keeps the parent, two repos with the same name get distinct names (in tasks and in the update summary), and a link to a repo is not synced twice.
- Your home folder is never treated as a parent folder (also for tasks created by 0.5.0/0.5.1), so tasks never block Claude from writing its own plans and memory.

## 0.5.1

- A session you interrupted (Esc) no longer stays "working" forever: Claude Code sends no event on an interrupt, so Taskspace now reads the end of the session transcript and shows it as **interrupted**. A session marked "working" with no activity for 30 minutes shows as **no activity**. Neither one blocks **Update Default Branch of All Repos** anymore.
- When repos are skipped because Claude is in the middle of a turn, the summary says how long each session has been quiet and offers **Update skipped…**, which asks for confirmation and updates them anyway (the other safety checks still apply).

## 0.5.0

- Works with a parent folder: open the folder that contains your repos (not a repo itself) and Taskspace uses the repos in its subfolders, both for new tasks and for **Update Default Branch of All Repos**. Tasks go next to that folder (`<folder>.tasks`).
- The task's `CLAUDE.md` carries the parent folder's `CLAUDE.md` / `CLAUDE.local.md` (kept up to date while the task window is open) and tells Claude where the folder's shared files are. The edit guard keeps those shared files read-only inside tasks, since they are not versioned and every task sees the same copy.

## 0.4.0

- ⚙ button at the top of the Taskspace view with quick settings: language, system notifications, session hooks, dependency copying, tasks folder, personal files and the update confirmation, each changed with one click.
- **Change Language…** in the view menu.

## 0.3.0

- New setting `taskspace.language`: choose English or Português (Brasil) for the panel, messages and notifications, independently of VS Code's language.
- **Update Default Branch of All Repos** now runs right away and shows a summary. The previous dry run + confirmation is still available with `taskspace.syncMain.confirm`.

## 0.2.0

First public version.

- Tasks across one or many repos: git worktrees for editable repos, the others as read-only context, each task in its own window.
- Personal files and dependency folders carried into every worktree (copy-on-write clone on APFS, Btrfs and XFS), kept out of the task's commits.
- Live status of Claude Code sessions with a status bar counter and system notifications (macOS, Windows, Linux).
- Edit guard that keeps the agent inside the task.
- Bring files from the main working tree (local diff with 3-way merge, untracked and ignored files).
- Review changes, linked PRs per repo through the GitHub CLI, and Finish after the merge.
- Update the default branch of all repos with a dry run.
- English and Brazilian Portuguese, getting-started walkthrough, tooltips throughout.
- Works on macOS, Linux and Windows; tested in CI on all three.
