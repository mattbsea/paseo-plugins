# Fork

This directory is a fork of [FirstMate](https://github.com/gpambrozio/paseo-plugins/tree/main/firstmate)
(`@gpambrozio/paseo-firstmate`), MIT licensed. Upstream author: Gustavo Ambrozio. See `LICENSE`.

The copied tree is upstream commit [`edf41b2`](https://github.com/gpambrozio/paseo-plugins/commit/edf41b2)
(version 0.5.0). The plugin id stays `firstmate`. Its files stay in
`$PASEO_HOME/plugin-data/firstmate/` (`server/data-dir.ts`), the same place an npm install uses, so
replacing the npm package with this fork keeps the existing home and records.

## Pull upstream changes

Add the upstream repository once:

```bash
git remote add upstream https://github.com/gpambrozio/paseo-plugins.git
git fetch upstream
```

See what changed in upstream's `firstmate/` directory since the copied commit:

```bash
git diff edf41b2 upstream/main -- firstmate/
```

Apply that diff onto `plugins/firstmate/` (this repo nests the plugin one level down):

```bash
git diff edf41b2 upstream/main -- firstmate/ \
  | sed -e 's#\(a\|b\)/firstmate/#\1/plugins/firstmate/#g' \
  | git apply --check
git diff edf41b2 upstream/main -- firstmate/ \
  | sed -e 's#\(a\|b\)/firstmate/#\1/plugins/firstmate/#g' \
  | git apply
```

Review the result before committing. A patch that mentions `firstmate/` inside a file body, not only
on a path line, can be rewritten by the `sed`. If `git apply` rejects the patch, apply the diff by
hand from the `git diff` above.

After a sync, keep the plugin id and `plugin-data/firstmate` path as they are.
