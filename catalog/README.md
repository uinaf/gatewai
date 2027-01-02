# Model catalog

Release builds embed `catalog/models/`, generated from the pinned
[upstream catalog](https://github.com/router-for-me/models) in `catalog/upstream/`
and our [overlay](overlay/). Upstream wins duplicate additions. Overrides
and removals still apply. Upstream tests use CLIProxyAPI's own catalog.
After edits, check from the repository root:

```sh
git submodule update --init
scripts/tree.sh
node --test catalog/*.test.mjs
```

## Add a model

1. Add the entry to its section in `overlay/models.json`. Set `_after` to the
   ID it follows, or omit it to append. For Codex, also copy the official entry from
   [openai/codex](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json)
   into `overlay/codex_client_models.json`. Set `$inherit` to the closest
   upstream slug to fill missing fields such as `base_instructions`.
   The merged entry needs a numeric `priority` for ordering.
2. Check capabilities against the live provider API, especially Claude thinking
   modes and Codex effort levels. Cite the call in the pull request.

## Correct an upstream value

Add the fields to `overlay/overrides.json` under the catalog file, section and
ID. Overrides replace top-level fields only and exclude `codex_client_models.json`.
Use the live provider API's value and cite the call in the pull request.

## Remove a model

Add its ID to [`removed.json`](removed.json) under its provider. That list
applies last, so a newer `upstream/` can't bring the model back. `codex` covers every plan.
`gpt-5.5` keeps its client entry, which the gateway uses for custom models.

## Prune

When `scripts/tree.sh` prints `already upstream, prune from overlay`, delete those
entries. If upstream renames an `_after` or `$inherit` target, the script
fails and names it. Point the entry at a current ID, or drop it.
