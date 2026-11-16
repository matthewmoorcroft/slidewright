# Contributing

slidewright is a fork of [lavish-axi](https://github.com/kunchenguid/lavish-axi), extended to build, review and present slide decks. Fixes and features go to [matthewmoorcroft/slidewright](https://github.com/matthewmoorcroft/slidewright).

## Workflow

1. Fork the repository, or create a branch if you have write access.
2. Make your change, with a test first for a bug fix or a new feature.
3. Run `pnpm run check` (build, lint, format check, typecheck, tests and generated-file freshness). The CI workflow runs the same on Linux, macOS and Windows.
4. Open a pull request against `main`.

## Repo conventions

- Node 22+, ESM-only JavaScript, and TypeScript `checkJs` validation.
- Do not reformat repo-provided `.agents/` skill content; `.prettierignore` excludes it intentionally.
- Do not hand-edit `CHANGELOG.md`; it is the upstream release history.
- Keep the core brand-agnostic: `pnpm run check:core` fails on brand assets, customer names, internal links and credentials.
- User-facing telemetry docs should stay minimal: anonymous usage telemetry, no sensitive content, and `LAVISH_AXI_TELEMETRY=0` opt-out.
