# Fork

This directory is a fork of [Cheapskate](https://github.com/Asherlc/paseo-plugins/tree/main/plugins/cheapskate),
MIT licensed. Upstream author: Asher Cohen. See `LICENSE`.

The copied tree is upstream commit [`27f84d1`](https://github.com/Asherlc/paseo-plugins/commit/27f84d16be4483a1176e2713504c1b898751fdc4)
(tag `v0.1.29`). The plugin id in `paseo-plugin.json` stays `cheapskate` so existing
`$PASEO_HOME/plugin-settings/cheapskate/` chains and `$PASEO_HOME/plugin-data/cheapskate/`
checkpoints and `usage.sqlite` totals carry over unchanged.

## Pull upstream changes

Add the upstream repository once:

```bash
git remote add cheapskate-upstream https://github.com/Asherlc/paseo-plugins.git
git fetch cheapskate-upstream
```

See what changed in upstream's `plugins/cheapskate/` directory since the copied commit:

```bash
git diff 27f84d1 cheapskate-upstream/main -- plugins/cheapskate/
```

Apply that diff onto `plugins/cheapskate/`:

```bash
git diff 27f84d1 cheapskate-upstream/main -- plugins/cheapskate/ | git apply --check
git diff 27f84d1 cheapskate-upstream/main -- plugins/cheapskate/ | git apply
```

Review the result before committing. If `git apply` rejects the patch, apply the diff by hand
from the `git diff` above.

After a sync, keep the plugin id `cheapskate` and `$PASEO_HOME/plugin-data/cheapskate/` paths as
they are, and do not commit an inner `plugins/cheapskate/package-lock.json` (this monorepo uses
the root `package-lock.json`).
