# Model catalog

The released gateway serves the models in [`models/`](models/).
Those files are generated: [upstream's models](https://github.com/router-for-me/models)
plus our [overlay](overlay/). Upstream wins when both have a model.
[Verify](../.github/workflows/verify.yml) embeds them in the image. Leave
[`internal/registry/models/`](../internal/registry/models) as upstream ships it, because
upstream's tests expect it. After a change here, rebuild and commit both:

```sh
bash catalog/refresh.sh
```

## Add a model

1. Add the entry to its section in `overlay/models.json`. Set `_after` to the
   ID it follows in listings. For a Codex model, also copy the official entry from
   [openai/codex](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json)
   into `overlay/codex_client_models.json`. Set `$inherit` to the closest
   upstream slug to fill fields that file lacks, such as `base_instructions`.
2. Check capabilities against the live provider API, especially Claude thinking
   modes and Codex effort levels. Cite the call in the pull request.

## Correct an upstream value

Add the fields to `overlay/overrides.json` under the catalog file, section and
ID. Overrides replace top-level fields only. Use the value the live provider
API reports, and cite the call in the pull request.

## Remove a model

Add its ID to [`removed.json`](removed.json) under its provider. A refresh applies
that list last, so an import can't bring the model back. `codex` covers every plan.
`gpt-5.5` keeps its client entry, which the gateway uses for custom models.

## Prune

When a refresh prints `already upstream, prune from overlay`, delete those
entries. If upstream renames an `_after` or `$inherit` target, the refresh
fails. Point the entry at a current ID, or drop it.
