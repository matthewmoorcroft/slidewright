# Contributing

slidewright is a fork of [lavish-axi](https://github.com/kunchenguid/lavish-axi), extended to build, review and present slide decks. Fixes and features go to [matthewmoorcroft/slidewright](https://github.com/matthewmoorcroft/slidewright).

## Workflow

1. Fork the repository, or create a branch if you have write access.
2. Make your change, with a test first for a bug fix or a new feature.
3. Run `pnpm run check` (build, lint, format check, typecheck, tests and generated-file freshness). The CI workflow runs the same on Linux, macOS and Windows.
4. If the change is visible to a person using slidewright, add one line under `## Unreleased` in [RELEASE_NOTES.md](RELEASE_NOTES.md), in plain words about the effect. A change with no visible effect (tests, refactors, documentation, build) adds none.
5. Open a pull request against `main`.

## Releases

Releases follow the version in `package.json` (and `plugin.json`, which `pnpm run build:plugin` generates from it). Slidewright's own line starts at 0.2.0; the 0.1.x numbers came from upstream.

1. `pnpm run release patch|minor|major|X.Y.Z` on an up-to-date `main` makes the branch `release/vX.Y.Z`, sets the version in both files, moves the `## Unreleased` notes under `## X.Y.Z - <date>` and commits. It pushes nothing and refuses an empty Unreleased.
2. Push the branch and merge its pull request like any other.
3. `pnpm run release:tag` on the updated `main` tags `vX.Y.Z` and pushes the tag. The release workflow publishes a GitHub release with that section as its notes.
4. To publish a prerelease first, push the release branch and run `pnpm run release:rc`. It tags `vX.Y.Z-rc.N` on the pushed commit (N counts up) and changes no file; the workflow publishes a prerelease. An rc is for a version that is not yet released, so after `vX.Y.Z` exists, start the next version with `pnpm run release`.

`.github/workflows/release.yml` runs on every pull request as a dry run (version, notes and `pnpm run check`, no publishing) and on every `v*` tag. A tag must match the version in `package.json` and `plugin.json`, a full tag must be on `main`, and `pnpm run check` must pass before anything is published. Only the publish job holds `contents: write`. Add `--remote <name>` to a release command when the repository's remote is not `origin`, and `--dry-run` to `release:tag` or `release:rc` to see the tag without pushing it.

Release tags are permanent. The ruleset in [.github/rulesets/release-tags.json](.github/rulesets/release-tags.json) stops `v*` tags being deleted or moved; apply it to a repository with `gh api repos/<owner>/<repo>/rulesets --input .github/rulesets/release-tags.json`. A tag pushed by mistake needs an administrator to disable the ruleset first.

## Repo conventions

- Node 22+, ESM-only JavaScript, and TypeScript `checkJs` validation.
- Do not reformat repo-provided `.agents/` skill content; `.prettierignore` excludes it intentionally.
- Do not hand-edit `CHANGELOG.md`; it is the upstream release history. Slidewright's own notes live in `RELEASE_NOTES.md`.
- Keep the core brand-agnostic: `pnpm run check:core` fails on brand assets, customer names, internal links and credentials.
- User-facing telemetry docs should stay minimal: anonymous usage telemetry, no sensitive content, and `LAVISH_AXI_TELEMETRY=0` opt-out.
