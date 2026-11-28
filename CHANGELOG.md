# Changelog

## 0.4.0

- ⚙ button at the top of the Taskspace view with quick settings: language, system notifications, Claude Code hooks, dependency copying, tasks folder, personal files and the update confirmation, each changed with one click.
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
