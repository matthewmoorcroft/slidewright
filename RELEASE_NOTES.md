# Release notes

What changed in each slidewright release, newest first. This file is slidewright's own history; `CHANGELOG.md` is the upstream lavish-axi history and is never edited here.

**Rule:** every pull request that changes what a person sees or does adds one line under `## Unreleased`, in plain words about the effect, not the code. A pull request with no visible effect (tests, refactors, documentation, build changes) adds none. `pnpm run release` moves the lines under a version heading when a release is cut; see [CONTRIBUTING.md](CONTRIBUTING.md#releases).

## Unreleased

- Hosted decks: `deck hosted adopt` lets the hosting app hold a deck's source, so several people's agents can edit different slides through its MCP tools with a version history; `deck hosted pull` keeps your folder as a working copy, and agents can claim a comment to show they are working on it.
- Hosted review: `deck hosted mcp` prints the setup to connect Claude Code or another agent client to the hosting app, with the sign-in token fetched fresh on every connection by `deck hosted token --header` instead of stored in a config file.
- Releases: slidewright now has versioned releases with notes in this file, cut with `pnpm run release`, and a prerelease path for testing a build before it ships.
