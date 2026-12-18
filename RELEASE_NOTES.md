# Release notes

What changed in each slidewright release, newest first. This file is slidewright's own history; `CHANGELOG.md` is the upstream lavish-axi history and is never edited here.

**Rule:** every pull request that changes what a person sees or does adds one line under `## Unreleased`, in plain words about the effect, not the code. A pull request with no visible effect (tests, refactors, documentation, build changes) adds none. `pnpm run release` moves the lines under a version heading when a release is cut; see [CONTRIBUTING.md](CONTRIBUTING.md#releases).

## Unreleased

- Hosted review: the Edit page in the hosting app has an Export menu that builds a PDF, PowerPoint file or GIF in the app, the same as the local Export button, when the app has headless Chrome; Google Slides export stays local.
- Hosted review: the hosting app opens a deck on the same Edit page you use locally, to view, comment and present; pressing Comment on an element saves a shared comment at once, the Conversation panel shows everyone's comments with replies, resolve and whose agent has taken one up, and the local library lists the hosted decks you can see.
- Hosted decks: every comment now says who it is for (a person, their agent, or nobody; by default your own agent), only the addressed person's agent can claim it, `assign_comment` and `give_to_my_agent` hand it on, `deck poll` shows only your comments unless `--all`, a resolved comment links the version its fix made, and the Edit page's comment card has a To field with the deck's people as suggestions, with Give to my agent and Hand on on each thread.
- Hosted decks: a deck is now either local or in the app. `deck hosted publish` is the only way into the app and makes the app the deck's source (`deck hosted adopt` is another name for it); the review-copy mode is gone, an existing review copy stays viewable with a notice until its owner publishes again. Several people's agents can then edit different slides through its MCP tools with a version history; `deck hosted pull` keeps your folder as a working copy, and agents can claim a comment to show they are working on it.
- Hosted review: someone who can edit a deck the hosting app holds gets the slide toolbar and text editing on its Edit page; each change is one new version for everyone, signed with their name, stale slides are refused and Undo restores the previous version as a new one, while viewers keep a view-only page.
- Hosted review: `deck hosted mcp` prints the setup to connect Claude Code or another agent client to the hosting app, with the sign-in token fetched fresh on every connection by `deck hosted token --header` instead of stored in a config file.
- Hosted decks: the hosting app has a History page for a deck it holds (`<app>/deck/<id>/history`). It lists the versions with author, time, note and slides touched, shows each touched slide before and after, and restores an earlier version as a new one; it is open to people who can edit the deck.
- Releases: slidewright now has versioned releases with notes in this file, cut with `pnpm run release`, and a prerelease path for testing a build before it ships.
