# AGENTS.md

gatewai is CLIProxyAPI, pinned as a submodule, plus our patches, our own files and a web UI.

- `cliproxyapi/`: the upstream release. Never edit it.
- `patches/`: changes to upstream files, one topic per patch. The message says why.
- `overlay/`: our own Go files, at their place in the upstream tree. Name new ones `uinaf_*.go`.
- `deps/go.mod`: dependencies we need newer than upstream has them. Go uses the higher version.
- `catalog/`: the models we serve: upstream's, pinned as a submodule, plus ours. See its [README](catalog/README.md).
- `console/`: the web UI. See its [AGENTS.md](console/AGENTS.md).

## Build and test

`scripts/tree.sh` builds `tree/` from the parts above. Run Go there, and follow `tree/AGENTS.md` for Go code.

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

Add a new file of ours to `overlay/` itself, then run `scripts/tree.sh`.
Keep changes that only touch tests in `steady-tests`. They release nothing.

## When a patch no longer fits

Renovate pins each CLIProxyAPI release. The error names the patch, file and version.

```bash
scripts/tree.sh -3               # stops at the conflict, with markers in the file
cd tree                          # fix it, then
git add -A && git am --continue  # repeat until all patches are in
../scripts/tree.sh save
```

If upstream now does the same, run `git am --skip` instead.
To pin a release by hand, set the tag in `.gitmodules` and check out the same tag in `cliproxyapi/`.

## Releases

- [Verify](.github/workflows/verify.yml) tests what we touch, and everything when CLIProxyAPI is updated. Before a [release](.github/workflows/release.yml) it runs upstream's whole suite on that commit, and publishes the images it built and tested.
- A version is the CLIProxyAPI version plus the run number, such as `8.2.0.57`. It never changes once published.
- [plan-release.sh](.github/scripts/plan-release.sh) decides which images a commit ships.
