# Deck versioning

Design note, 27 Sep 2026. Status: **built** (28 Sep 2026) in `slides/src/snapshots.js`, with the CLI in `slides/src/snapshot-commands.js` and the History page in `slides/src/history-routes.js`. The README's History section is the user-facing contract; the notes under "As built" record where the build settled a detail this design left open.

## The requirement

Prior decks are never lost, every revision can be reverted, and the model stays simple. The captain chose the model on 27 Sep: **no git repositories and no database**. It is the local backup habit that already works for him, made automatic and indexed:

- A full, timestamped snapshot of the deck is taken automatically **before every change round**, and never deleted.
- It is easy to see when each snapshot was taken and what it was: an index lists the timestamp, the round and a one-line summary of what changed.
- Reverting is easy, and **restoring a snapshot first snapshots the current state**, so nothing is ever lost.
- Comparing two snapshots is a later feature; the format should make it easy.

Today that habit is a folder of hand-made copies next to the deck (`deck.pre-live-edit-backup-20260927-1351.html` and a dozen like it): full copies, never deleted, but with no index, no record of what each round changed, and only `deck.html` covered.

## Options considered

| Option                                                                        | How revert works                                           | How compare works                                                          | Why not, or why                                                                                                                                                                                          |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git repository per deck folder, one commit per round, tags for named versions | `git checkout <round> -- deck.html`, or a revert commit    | `git diff` between tags; slide-level diffs need tooling on top             | Strong history, but it adds a tool and a mental model the captain does not use for decks, binary assets bloat it, and a mistaken `reset` or `clean` can still destroy work. **Rejected by the captain.** |
| Lavish or tellr style save points in a store                                  | Pick a save point in a UI                                  | Per save point in the UI                                                   | Needs a database or server state. tellr caps save points at 40 and deletes every newer one on restore, which breaks "never lose a version". **Rejected.**                                                |
| **Append-only full snapshots in the deck folder, with an index**              | Copy a snapshot back, after snapshotting the current state | Snapshots share one layout, so `diff -r`, or per-slide hashes in the index | Plain files the captain can open, copy or zip. Nothing to install, no history to corrupt. Costs disk space, which hard links reduce. **Chosen.**                                                         |

## Design

### Layout

Snapshots live inside the deck folder, beside the source they protect:

```
mydeck/
  deck.json                  config: design pack, theme, tokens, materials
  deck.html                  the stacked slides (source of truth)
  theme/                     generated from the design pack
  materials/                 linked reference docs, images, source decks
  .rounds/                   raw review rounds from `deck poll` (append-only)
  deck.review.html           derived review build (never snapshotted)
  snapshots/
    INDEX.md                 human index, newest first
    index.jsonl              one JSON object per snapshot, append-only
    20260927-135102-round-0007/
      deck.html  deck.json  theme/  materials/  …
    20260927-161940-before-restore/
      …
```

A snapshot folder is named `<YYYYMMDD-HHMMSS>-<trigger>`, where the trigger is `round-NNNN`, `apply`, `before-restore` or `manual`. It holds a full copy of the deck folder except `snapshots/`, `.rounds/` (already append-only, and keyed by the same round numbers) and `deck.review.html` (rebuilt from `deck.html`). Because `theme/` is included, `snapshots/<id>/deck.html` opens in a browser exactly as the deck looked then, even after the design pack changes.

Files that are byte-identical to the previous snapshot are hard-linked rather than copied, so fonts, logos and untouched materials cost nothing per round. On a filesystem without hard links the snapshot falls back to copies.

### Index

`index.jsonl` gets one line per snapshot and is never rewritten:

```json
{
  "id": "20260927-135102-round-0007",
  "created_at": "2026-09-27T13:51:02Z",
  "trigger": "round",
  "round": "0007",
  "summary": "Before round 7: 33 comments on slides 2-41",
  "since_previous": { "changed": [5, 9, 12], "added": [13], "removed": [] },
  "files": [{ "path": "deck.html", "sha256": "…" }],
  "slides": [{ "index": 1, "id": "slide-1", "hash": "e71652a45de43839" }]
}
```

`INDEX.md` is regenerated from it, newest first, for reading at a glance:

| When         | Snapshot                     | Why                                        | Since the previous snapshot |
| ------------ | ---------------------------- | ------------------------------------------ | --------------------------- |
| 27 Sep 13:51 | `20260927-135102-round-0007` | Before round 7: 33 comments on slides 2-41 | 3 slides changed, 1 added   |

The one-line summary says what the snapshot is (the round and the comments it came before). "Since the previous snapshot" says what changed between the two, computed from per-slide content hashes (`deck hash`, tellr's normalisation with positional ids ignored, so renumbering alone never counts as a change).

### When snapshots are taken

Automatically, before anything changes the deck:

- **`deck poll`**, right after a feedback round is saved under `.rounds/` and before it is handed to the agent. This is "before every change round", tagged with the round number and summarised from the round's comments.
- **`deck apply`**, before it rewrites `deck.html`, when nothing has been snapshotted since the deck last changed. This covers first drafts and edits made outside a review round.
- **`deck restore`**, before it restores anything.
- **`deck snapshot [--note "…"]`**, by hand, for a named version such as "sent to the customer".

A snapshot is skipped when the deck is byte-identical to the latest snapshot, so a round that changes nothing does not add a copy.

### Revert

`deck snapshots` lists the index. `deck restore <id>`:

1. takes a `before-restore` snapshot of the current deck;
2. copies `deck.html`, `deck.json`, `theme/` and `materials/` back from the chosen snapshot;
3. rebuilds `deck.review.html`, so an open Lavish review reloads;
4. leaves `snapshots/` and `.rounds/` untouched.

Restoring the `before-restore` snapshot undoes a restore, so a mistaken revert is itself revertible. Reverting one slide is the same idea at slide level: `deck restore <id> --slides 5` splices slide 5 from the snapshot through `deck apply --op EDIT`, which proves every other slide unchanged.

### Compare (later)

The index already carries what comparison needs: per-slide hashes for every snapshot. `deck compare <a> <b>` can then list changed, added and removed slides without parsing HTML, and build a side-by-side review page of just those slides from the two snapshot folders. Because the snapshots share one layout, `diff -r snapshots/<a> snapshots/<b>` works in the meantime.

### Never deleted

No command deletes a snapshot. Clearing space is a manual act by the captain (removing old folders by hand, or zipping them away), and the index keeps their rows, so the history still shows they existed.

## As built

- Snapshot ids use local time, like the hand-made backups they sit beside; `created_at` is UTC. Listings sort by `created_at`, so an imported backup lands at its own time however late it was imported.
- A snapshot also leaves out `deck.present.html` and hand-made `deck.*backup*.html` files (import adopts those instead), plus symlinks, `.git/` and `node_modules/`.
- `deck snapshot` takes `--label` (or `--note`) and always takes a snapshot, even of an unchanged deck, because naming a version is the point. `restore` always takes its `before-restore` snapshot too. `poll` and `apply` skip an unchanged deck, and the round record's `snapshot` names the snapshot that holds the deck as it was before the round either way.
- A snapshot that cannot be taken stops `deck apply` before it writes. In `deck poll` the round is already on disk, so the failure is recorded on the round (`snapshot_error`) and never holds it back.
- Imported snapshots hold only `deck.html` (hard-linked to the backup, never moving or changing it) and record `source`, `time_from` and `assets: "deck"`: their images and fonts resolve against the deck folder when previewed. Their summary is the matching `BACKUPS.md` line or table row, else `Hand-made backup (<label>)`.
- Comparison is `deck diff <deck> <a> [<b>]` (`b` defaults to `current`). It aligns slides by content hash (longest common subsequence), so a moved slide reads as moved and renumbering never reads as a change; unmatched slides between two unchanged ones pair up as changed.
- A split deck (one file per slide, README "One file per slide") is snapshotted like any other: the snapshot holds `slides/`, `deck.json` with the order, and the built `deck.html`, so it still opens in a browser. `split`, `join` and a forced `build` add the triggers `split`, `join` and `build`, `deck slide` adds `slide`, `deck motion` adds `motion`, and each Edit-page change (README "The Edit page's own changes apply at once") adds `edit`, which the page's Undo restores. Restore replaces `slides/` as a whole, and restoring a snapshot from before the split makes the deck one deck.html again. Edit locks (`.locks/`) are never copied.
- Exports (`deck export`, the export panel) are recorded as notes: `kind: "note"` lines in `index.jsonl` with no snapshot folder, shown in INDEX.md, `deck snapshots` and the History page at their time, so the history says when a deck was last exported. Notes are kept apart from snapshots when the index is read, so nothing restores, compares or links one, and they never count as the previous snapshot.
- Not built yet: slide-level restore (`deck restore <id> --slides 5`). On a split deck it is copying one `slides/<id>.html` back from a snapshot and running `deck build`.

## What the foundation already guarantees

- A deck is one self-contained folder: `deck.json`, `deck.html`, the generated `theme/` and its linked `materials/`. Nothing outside it is needed to render it, so a copy of the folder is a complete snapshot.
- Only four commands write the deck: `deck new` (refuses to overwrite an existing deck), `deck apply`, `deck renumber` and `deck theme`. Those, plus the round handoff in `deck poll`, are the hook points above.
- Review rounds are already append-only and numbered in `.rounds/`, and the snapshot trigger reuses those numbers.
- `snapshots/` is written only by `slides/src/snapshots.js` (`SNAPSHOTS_DIR` in `slides/src/deck-config.js`).
- Per-slide content hashes (`deck hash`) exist, so "what changed since the previous snapshot" and later comparison need no new machinery.

## Migrating existing decks

The captain's current hand-made backups can be imported once as snapshots: each `deck.*backup*.html` becomes a folder named from the timestamp in its filename (or its modification time), with trigger `imported` and a summary taken from the filename (`pre-live-edit`, `pre-punchlist`, `pre-obsmap`).
