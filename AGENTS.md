# AGENTS.md

- Never edit `cliproxyapi/`, the pinned upstream submodule.
- `patches/` changes upstream files. Keep one topic per patch and explain why.
- `overlay/` mirrors upstream paths for our Go files. Name new files `uinaf_*.go`.
- Pin newer dependencies in `deps/go.mod`. Go selects the higher version.
- See the [model catalog](catalog/README.md) and [console instructions](console/AGENTS.md).

## Build and test

Run Go in `tree/`. Follow `tree/AGENTS.md` for Go code.

```bash
git submodule update --init
scripts/tree.sh
cd tree
go test ./internal/registry             # one package
go test $(../scripts/tree.sh packages)  # every package we touch
```

## Change Go code

Every patched line can conflict with the next upstream release. Put logic in `overlay/` and patch only the call to it.
In `tree/`, a Git repository with one commit per patch:

```bash
git add -A && git commit --fixup <patch commit>         # change a patch
git rebase -i --autosquash refs/gatewai/base
git add -A && git commit -m "topic" -m "Why we need it" # or add one
../scripts/tree.sh save                                 # write patches/ and overlay/
```

`save` requires a clean `tree/` and only copies back existing overlay files.
Add new ones directly to `overlay/`, then run `scripts/tree.sh` from the root.
Keep test-only changes in `steady-tests` so they don't trigger a release.

## When a patch no longer fits

Renovate pins each CLIProxyAPI release. The error names the patch, file and version.

```bash
scripts/tree.sh -3               # stops at the conflict, with markers in the file
cd tree                          # fix it, then
git add -A && git am --continue  # repeat until all patches are in
../scripts/tree.sh save
```

If upstream now does the same, run `git am --skip` instead of continuing that patch.
After saving, rerun `scripts/tree.sh` from the root: the conflict stopped workspace and catalog generation.
To pin a release by hand, set the tag in `.gitmodules` and check out the same tag in `cliproxyapi/`.

## Releases

- On PRs, [Verify](.github/workflows/verify.yml) builds both images and tests touched Go packages, or all packages on CLIProxyAPI updates.
- With `PUBLISH_IMAGES=true` on `main`, [Release](.github/workflows/release.yml) compares pushes with the last successful release. [The planner](.github/scripts/plan-release.sh) ignores Markdown. Manual runs or no baseline select both images.
- If any image qualifies, Verify runs the full suite and builds both. Release publishes only the selected images, exactly as tested, to GHCR. It never deploys.
- Tags combine the CLIProxyAPI version and run number. Published tags are immutable.
