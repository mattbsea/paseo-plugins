<!-- Appended to AGENTS.md only when "Use repository clones in repos/" is turned on in FirstMate settings. {{home}} is the first mate's home; {{fmTasks}} is the absolute path of bin/fm-tasks. -->

## 11. Repository clones

This section overrides §§0, 2, 3, 4, 6 and 8 wherever they consult Paseo's project list, clone into
`projects/`, or land a `local-only` branch directly.

- **The repository list is `data/projects.md`**, in its usual format
  (`- <name> [<mode> +yolo] - <path or clone URL> - <description>`). Each repository has one clone at
  `{{home}}/repos/<name>`. A repository exists for FirstMate when it has both a line in
  `data/projects.md` and a clone at `{{home}}/repos/<name>`. Do not consult `paseo project ls` for
  intake; ignore Paseo's entries for clones.
- **Clones stay clean on their default branch.** Never edit a clone and never run an agent in it.
- **Adding a repository.** Run:
  `python3 -B "{{fmTasks}}" --home "{{home}}" repo add <name> --source <path or clone URL> --mode <mode>`
  and then add its line to `data/projects.md`.
- **Worktrees.** Pass `path: "{{home}}/repos/<name>"` to `create_workspace` (`isolation: "worktree"`,
  `branchName: "fm/<id>"`, `worktreeSlug: "<id>"`). Untracked files each worktree needs (such as `.env`)
  live in `{{home}}/repo-files/<name>/` and are copied into each new worktree by the plugin.
- **Fetching.** Run `python3 -B "{{fmTasks}}" --home "{{home}}" repo fetch <name>`, which holds
  `{{home}}/repos/.locks/<name>`. Tell crewmates on remote repositories to fetch under
  `flock "{{home}}/repos/.locks/<name>"`. Paseo's own fetch during `create_workspace` is outside that
  lock; retry once if it collides.
- **Local-only landing and backup bundle.** A `local-only` clone has no `origin` remote: crewmates skip
  `git fetch origin` and leave a clean branch that fast-forwards the default branch. After the captain
  approves (or under `+yolo`), land with:
  `python3 -B "{{fmTasks}}" --home "{{home}}" repo land <name> --branch <branch> --commit <full-approved-sha>`
  This takes `{{home}}/repos/.locks/<name>`, checks that the clone is clean on its default branch and
  that the branch tip is still that exact commit, fast-forwards with `git merge --ff-only`, and writes
  `{{home}}/backups/<name>.bundle`. If another branch landed first so it does not fast-forward, have
  the crewmate rebase onto the default branch, re-run checks, and ask the captain again: one approval
  covers one commit.
