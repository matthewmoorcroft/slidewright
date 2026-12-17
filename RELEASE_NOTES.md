# Release notes

What changed in each slidewright release, newest first. This file is slidewright's own history; `CHANGELOG.md` is the upstream lavish-axi history and is never edited here.

**Rule:** every pull request that changes what a person sees or does adds one line under `## Unreleased`, in plain words about the effect, not the code. A pull request with no visible effect (tests, refactors, documentation, build changes) adds none. `pnpm run release` moves the lines under a version heading when a release is cut; see [CONTRIBUTING.md](CONTRIBUTING.md#releases).

## Unreleased

- Hosted review: `deck hosted mcp` prints the setup to connect Claude Code or another agent client to the hosting app, with the sign-in token fetched fresh on every connection by `deck hosted token --header` instead of stored in a config file.
- Releases: slidewright now has versioned releases with notes in this file, cut with `pnpm run release`, and a prerelease path for testing a build before it ships.
