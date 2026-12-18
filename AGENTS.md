# AGENTS.md

This file is loaded every session. It keeps only rules that apply to almost every change. Detail lives in the doc that owns it.

- [README.md](README.md) owns the user-facing contract: features, CLI flags, environment variables, keyboard shortcuts, export and share, and session-end etiquette.
- CLI output owns what agents are told while using Lavish: `lavish-axi --help`, `lavish-axi design`, and `lavish-axi playbook <id>` (`src/cli.js`, `src/design-reference.js`, `src/playbooks.js`). The generated skill (`src/skill.js` to `skills/lavish/SKILL.md`) stays a stub that points at those commands. Do not copy CLI-owned instructions into the skill.
- [VISION.md](VISION.md) owns the acceptance policy. Change it only through the author.
- [docs/invariants.md](docs/invariants.md) owns architecture internals, security rationale, and easy-to-reintroduce failure modes. Read the section for the area you are editing before changing it.
- Update the owner when a contract changes. Edit this file only when an every-session rule changes.

## This fork

- This repository is a slide-specific fork of lavish-axi that builds, reviews and presents decks; it tracks the `upstream` remote for Lavish releases. Slide code lives in `slides/` and design packs in `designs/`. Touch Lavish's own files only where the fork plugs in (the `deck` command and command names in `src/cli.js`, the identity imports in `src/paths.js` and `src/server.js`, visible strings that read `APP_NAME`, the Present and Export plug points marked `slidewright:` in `src/server.js`, `src/chrome-client.js` and the SDK's scroll report, the internal `--no-start` flag of `poll` in `src/cli.js` (`runningServerOnly`), which `localNotesOf` uses so a hosted deck's poll never starts a server, `hostedNoticeHtml` in the chrome page's composer (the local Edit page's link to the app for a deck it holds), the SDK's `slideTargetOf`, which puts a comment's slide id and held step in its target, and the instant-edit channel: the SDK's `deckEdit` and `editing` (which tells a hosted page an Edit text session is open), the chrome's `relayDeckEdit` and `registerDeckEditRoutes` in `src/server.js`; and the hosted mode of `createChromeHtml` and `chrome-client.js` (`hosted`/`HOSTED`), which the hosting app's Edit page uses), so upstream merges stay cheap.
- README's "This fork: slide decks" section owns the deck contract (`deck.json`, one file per slide, commands, the loop and its fan-out). [docs/invariants.md](docs/invariants.md#slide-decks-this-fork) owns its failure modes, [designs/README.md](designs/README.md) the pack format, [docs/versioning.md](docs/versioning.md) the versioning design, and [NOTICE](NOTICE) attribution.
- The app is `slidewright` (a working name). User-facing names and commands, the browser wordmark and favicon, the default port, the state directory, their env vars and the `/health` app id all come from `slides/src/identity.js`; never hardcode a name, and never show "Lavish" in the browser UI or CLI output (`test/fork-brand.test.js`). Upstream Lavish internals (other `LAVISH_AXI_*` vars, storage keys, `[lavish]` log prefixes, `data-lavish-*` attributes, identifiers) keep their names so merges stay cheap.
- Tellr compatibility is a requirement: 1280x720 `<div class="slide">` frames, design packs in the Claude Design / tellr bundle format, and tellr's EDIT / ADD / EXPAND contract. Re-implement tellr behaviour in this project's own words; do not copy its prompt text or code.

## Commands

```sh
pnpm run check          # build, lint, format check, typecheck, tests, and skill freshness
pnpm run build          # bundle dist/cli.mjs and copy chrome/design assets into dist
pnpm run build:skill    # regenerate skills/lavish/SKILL.md from src/skill.js
pnpm run build:designs  # regenerate design-pack manifest tokens[] from the pack CSS
pnpm test               # node:test runner (test/*.test.js and slides/test/*.test.js)
pnpm run lint           # ESLint over bin src test scripts slides
pnpm run format:check   # Prettier check
pnpm run typecheck      # tsc --noEmit (checkJs)
```

Releases: `pnpm run release <patch|minor|major|X.Y.Z>` (branch only, pushes nothing), `pnpm run release:tag` (on main) and `pnpm run release:rc`. [CONTRIBUTING.md](CONTRIBUTING.md#releases) owns the flow. Never push a `v*` tag yourself: release tags are permanent and publish a release, so each one is the user's explicit ask.

One file: `node --test test/server.test.js`. Slide tests only: `node --test 'slides/test/*.test.js'`. One name: `node --test --test-name-pattern "createOpenOutput" test/cli-output.test.js`.
Opt-in browser suites need `chrome-devtools-axi`: `LAVISH_AXI_BROWSER_E2E=1 node --test test/layout-audit-browser.test.js test/layout-warning-inbox.browser.test.js`.
Real PDF and PowerPoint exports: `LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/export.browser.test.js` (set `SOFFICE` to a LibreOffice `soffice` to also convert the .pptx).
Seven-tab pool regression: `LAVISH_AXI_BROWSER_E2E=1 node --test test/event-transport.browser.test.js`.
`prepack` and `prepare` both run `build`. `pnpm run check` fails if `skills/lavish/SKILL.md` drifts from `createSkillMarkdown()`, if root `plugin.json` drifts from `pnpm run build:plugin`, or if a design pack's manifest tokens drift from `pnpm run build:designs`.

## Project conventions

- Node 22+, ESM-only JavaScript (`"type": "module"`). No TypeScript source. `.js` files are validated with `checkJs`.
- Use TDD for bug fixes and new features (see the `test-driven-development` skill).
- Run `pnpm run check` before pushing.
- Treat repo-provided `.agents/` skill content as vendored. Prettier ignores it.
- Do not hand-edit `CHANGELOG.md`; it is the upstream release history, and the `Guard generated files` workflow rejects PRs that change it. A pull request that changes what a person sees or does adds one line under `## Unreleased` in `RELEASE_NOTES.md`; one with no visible effect adds none.
- Changes reach `main` through a pull request that passes `pnpm run check` and the CI workflow. [CONTRIBUTING.md](CONTRIBUTING.md) owns the workflow.
- Tests that start the server set `SLIDEWRIGHT_STATE_DIR` (not `LAVISH_AXI_STATE_DIR`, which is ignored) and use an ephemeral port.
- `run()` returns on `--version` / `-v` / `-V` before `ensureStateDir` and telemetry (`test/cli-version.test.js`). New startup work goes after that short-circuit.
- `canonicalFile` runs `realpath`. Two paths to the same file are one session.
- `normalizeArgv` must let AXI `RESERVED_COMMANDS` (including `update`) pass through. A bare `slidewright update` must not become `open update`.

## Safety and correctness

Each line is the rule. [docs/invariants.md](docs/invariants.md) has the failure mode.

- The session key is the canonical artifact path. It is not a secret. No route may treat key possession as authorization. [Process model](docs/invariants.md#process-model).
- Never signal a listener by port alone. Stop only a Lavish PID bound to that exact address, or `POST /shutdown` on an owned server. [Process model](docs/invariants.md#process-model).
- Adopt, replace, or stop only a server `isOwnedServer` owns. Another installation's server at a control address is a `SERVER_ERROR`, never used, replaced, or stopped. [Process model](docs/invariants.md#process-model).
- Every server replacement passes all previously requested hosts through `inheritedListenHosts` (`--also-listen`), dropping only IPs no longer on a local interface. [Process model](docs/invariants.md#process-model).
- Loopback is always requested. An unresolvable `LAVISH_AXI_HOST` is kept (`keepUnresolved`) and retried, never silently dropped. [Process model](docs/invariants.md#process-model).
- A wildcard listen request becomes loopback, and an alias that resolves to an all-interfaces address is refused. Never open a wildcard listener. [Process model](docs/invariants.md#process-model).
- Health probes use `node:http` and destroy the socket on every exit. Do not use `fetch`. [Process model](docs/invariants.md#process-model).
- Loopback binds first and is the port lock. A failed requested address stays in `pendingBinds` and is retried. Declare request-handler timers before the first bind. [Process model](docs/invariants.md#process-model).
- Host allowlist, then Origin/Referer guard. Header-less CLI control requests must keep working. `*` skips hostname membership and still rejects a malformed forwarded authority. [Process model](docs/invariants.md#process-model).
- Live-event WebSockets keep the ping/pong heartbeat so half-open sockets terminate. Idle self-shutdown keys off tracked live connections, not session status. [Process model](docs/invariants.md#process-model).
- The detached server entrypoint logs `uncaughtException` and exits 1 explicitly. Each listener keeps its `error` handler after `listening`. [Process model](docs/invariants.md#process-model).
- `/api/:key/prompts`, `/share`, whiteboard writes, and attachment upload/delete are same-origin guarded. The key alone must never queue a prompt or publish. [Request flow](docs/invariants.md#request-flow).
- Poll control `GET` and `POST` requests reject a present foreign Origin or Referer while header-less CLI requests keep working. [Request flow](docs/invariants.md#request-flow).
- The chrome page (`/session/:key`) answers `X-Frame-Options: DENY` and `frame-ancestors 'none'`. Keep that header off `/artifact/*` and `/whiteboard-frame`, which are framed. [Request flow](docs/invariants.md#request-flow).
- The artifact route injects only the one SDK `<script>` tag. Served artifact bytes otherwise match the file on disk. [Request flow](docs/invariants.md#request-flow).
- Artifact asset serving (`/artifact/:key/<path>`) resolves with `realpath` and never serves a symlink target outside the artifact directory. [Request flow](docs/invariants.md#request-flow).
- The artifact and present routes send CORS (`Access-Control-Allow-Origin: null`) only for an opaque-origin `Sec-Fetch-Dest: font` load of a font file (`slides/src/font-cors.js`), so sandboxed deck fonts load and nothing else is exposed. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Layout detection never emits `feedback`. Only a user prompt and the narrow fatal artifact-failure path may wake `lavish-axi poll`. [Request flow](docs/invariants.md#request-flow).
- Layout-diagnostics reports are fire-and-forget and never hold the artifact behind a round-trip. Ordinary layout findings are never relabelled fatal. [Request flow](docs/invariants.md#request-flow).
- The chrome mints each queued prompt's `prompt_id` (never from the iframe) and removes a queued note only when the transcript acknowledges that id. Evicted ids stay on `chat_ack_ids`. [Request flow](docs/invariants.md#request-flow).
- Only agent chat entries render as HTML. User entries are always escaped. [Request flow](docs/invariants.md#request-flow).
- A note's Sending state is derived from the existing send bookkeeping, never tracked separately. [Request flow](docs/invariants.md#request-flow).
- `/api/:key/prompts` rejects every new batch for an ended session. Only the internal `restore` replay is exempt. [Request flow](docs/invariants.md#request-flow).
- A session the user ended never reopens without explicit opt-in (`reopen: true`, the CLI's `--reopen`). [Request flow](docs/invariants.md#request-flow).
- Poll ownership is exclusive per session in `activePolls`. Takeover installs the new holder before releasing the old one, and claims, including the reply write, serialize through `pollOwnershipLock`. [Request flow](docs/invariants.md#request-flow).
- Every poll exit path undoes the presence it set and cancels the disconnect grace timer. `/api/poll` subscribes to closure before its first `await`. [Request flow](docs/invariants.md#request-flow).
- Poll stdout is reserved for the final JSON/TOON response. Recurring wait ticks go to stderr only on a TTY, and notification failure never affects the poll. [Request flow](docs/invariants.md#request-flow).
- The chrome never promotes presence to `working` on send. It renders only the state the live stream reports. [Request flow](docs/invariants.md#request-flow).
- Poll feedback field order is `prompts`, `artifact_failures`, `next_step`, then `dom_snapshot`. Never move `next_step` after the snapshot. [Request flow](docs/invariants.md#request-flow).
- `takeFeedback` is destructive. A disconnected poll restores through `queuePrompts` `restore`: prepend, do not re-plan, re-emit `feedback`, and exempt only the request-wide attachment-ref cap. [Request flow](docs/invariants.md#request-flow).
- A disconnected-poll restore never overwrites a newer `dom_snapshot` or `artifact_failures` recorded after the take. [Request flow](docs/invariants.md#request-flow).
- A layout warning clears only on a newer artifact revision plus a complete pass at the same viewport class. Do not emit `feedback` for a detection. [Passive layout-warning inbox](docs/invariants.md#passive-layout-warning-inbox).
- The chrome never decides that a warning went away. Display strings come from `serializeLayoutWarnings`. [Passive layout-warning inbox](docs/invariants.md#passive-layout-warning-inbox).
- The active artifact load is durable in `session.artifact_load`. Only a newer `beginArtifactLoad` retires it, and only an explicit takeover reload replaces a superseded reviewer. [Passive layout-warning inbox](docs/invariants.md#passive-layout-warning-inbox).
- Reload and gate recovery probe `/health` before navigating. Do not call `location.reload()` directly for these recovery actions; the superseded-reviewer takeover card may reload directly after its 409 response. Sticky "Lavish is not running." copy is never cleared by a later successful load. [Live reload](docs/invariants.md#live-reload).
- Every recovery `/health` probe is bounded by an abort timeout, and its caller restores the control whether the probe answers, fails, or times out. [Live reload](docs/invariants.md#live-reload).
- Sticky copy never makes the gate overlay sticky. Every failure card keeps the bounded timeout and the **Show anyway** bypass. [Live reload](docs/invariants.md#live-reload).
- Shutdown banner text must be true for the `reason` that fired. Idle shutdown reloads nothing. [Live reload](docs/invariants.md#live-reload).
- `chrome-outdated` never reloads by itself, and a restart shows the banner instead of reloading while an unsent draft exists. The log-only shutdown `cause` is never widened into `reason`. [Live reload](docs/invariants.md#live-reload).
- Review-state restore sets values directly and dispatches no synthetic `change`/`input` events. [Live reload](docs/invariants.md#live-reload).
- A stored annotation draft is retired only after two artifact revisions report its selector missing. A retired draft is kept verbatim in `lavish-axi:retired-drafts:<key>` and never trimmed. [Live reload](docs/invariants.md#live-reload).
- The whiteboard channel token is not a secret. Trust is session-key binding plus descent from the artifact frame (`isArtifactChildWindow`). [Whiteboard](docs/invariants.md#whiteboard-mermaid-excalidraw).
- `/whiteboard-frame` stays framable by any origin and requires `?key=`. The channel token is signed over the session key. [Whiteboard](docs/invariants.md#whiteboard-mermaid-excalidraw).
- Whiteboard scenes persist in per-diagram sidecars, never in `state.json`. Stale user edits are never silently merged, and `handleInit` goes through `resolveWhiteboardInitAction`. [Whiteboard](docs/invariants.md#whiteboard-mermaid-excalidraw).
- Mermaid source stays authoritative. There is no scene-to-Mermaid reverse conversion. `mermaid` is pinned exactly. Persisted Excalidraw `appState` must not carry `theme` or a dark `viewBackgroundColor`. [Whiteboard](docs/invariants.md#whiteboard-mermaid-excalidraw).
- `/whiteboard-assets/*` keeps `Access-Control-Allow-Origin: *` so fonts load in the opaque-origin frame, plus `Cache-Control: no-cache` and sendFile `dotfiles: "allow"`. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Mermaid skeletons re-materialize after Excalidraw fonts load, saved-scene repair is expansion-only, and `restoreMermaidLabelLineBreaks` runs before `convertToExcalidrawElements`. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Every store mutation takes `store.lock`. `referencedAttachmentIds` stays lock-free. [Image attachments](docs/invariants.md#image-attachments).
- Attachment identity is the content-addressed file. `queuePrompts` re-derives path, mime, bytes, and dimensions from disk. Resolution is all-or-nothing. `boundAttachmentRefs` runs before any filesystem await. [Image attachments](docs/invariants.md#image-attachments).
- Uploads are magic-byte validated and ignore `Content-Type`. Accepted types derive from `ACCEPTED_IMAGE_MIME`, never a second hardcoded list. [Image attachments](docs/invariants.md#image-attachments).
- Upload results bind to the requesting document by `ATTACHMENT_NONCE` plus `event.source === parent`. [Image attachments](docs/invariants.md#image-attachments).
- An oversized file is decided `error` before its bytes are read. [Image attachments](docs/invariants.md#image-attachments).
- The composer notice is derived on every render, paste and drop go through `transferredFiles`, and the chip send gate holds back only the composer's own message and an explicit end. [Image attachments](docs/invariants.md#image-attachments).
- Do not put a body-parser `limit` on the attachment upload route. Drain the body, then 413. The chrome is the confused deputy for iframe uploads and shares one page-wide budget with the composer. [Image attachments](docs/invariants.md#image-attachments).
- Removing a chip never deletes an attachment. Only the reference-aware sweeper and the same-origin `DELETE` route for unreferenced attachments delete. No iframe-driven delete. Cap admission goes through `admitAttachmentCharge` and charges allocated blocks. [Image attachments](docs/invariants.md#image-attachments).
- The sweeper never removes a referenced attachment (references include the delivery grace): TTL cleanup reaps an unreferenced file past the TTL, and disk or object-cap pressure may evict an unreferenced file earlier once it is older than `ATTACHMENT_EVICTION_GRACE_MS`. [Image attachments](docs/invariants.md#image-attachments).
- Attachment admission runs under the store lock and refuses with 507. `maxObjects` derives from the disk budget, and `removeAttachment` deletes the sidecar first. [Image attachments](docs/invariants.md#image-attachments).
- A dedup upload's mtime refresh is never swallowed into success. Env limits floor before the bounds check and require `>= 1`, and only `0`/`off` disables one. [Image attachments](docs/invariants.md#image-attachments).
- Attachment files and dirs are owner-only (`0600`/`0700`), set explicitly at creation and re-asserted by `ensureAttachmentDir`. [Image attachments](docs/invariants.md#image-attachments).
- Export makes no outbound requests. Local reads stay inside the artifact directory after `realpath`. A symlink must not escape. [Export (local-asset inlining)](docs/invariants.md#export-local-asset-inlining).
- Export and share inline confined same-directory resources and redact every other absolute `file://` URL to `about:blank` so local paths never leak. [Export (local-asset inlining)](docs/invariants.md#export-local-asset-inlining).
- Exports strip the injected SDK and escape inlined `</script>`/`</style>`. Hosted shares never include the SDK. [Export (local-asset inlining)](docs/invariants.md#export-local-asset-inlining).
- `--unpublish` is not a deletion. There is no clear-password path. Empty share flag values are refused. A lost create response must not offer a recovery the host cannot perform. Suggested commands never contain a password placeholder. [Hosted sharing (ht-ml.app)](docs/invariants.md#hosted-sharing-ht-mlapp).
- Share passwords are minted only in `src/share-password.js`. Lavish persists neither the password nor `update_key`. [Hosted sharing (ht-ml.app)](docs/invariants.md#hosted-sharing-ht-mlapp).
- The share route echoes a password only when it minted one. [Hosted sharing (ht-ml.app)](docs/invariants.md#hosted-sharing-ht-mlapp).
- Share writes classify failure through `hostRejectedShareWrite`, where only a 4xx proves nothing landed. An echoed `site_id` is untrusted, and recovery commands come only from `republishCommand`/`unpublishCommand`. [Hosted sharing (ht-ml.app)](docs/invariants.md#hosted-sharing-ht-mlapp).
- Every surface reporting a page as newly gated carries the CDN public-to-private caveat. [Hosted sharing (ht-ml.app)](docs/invariants.md#hosted-sharing-ht-mlapp).
- `DESIGN_PRIORITY_RULE` is stated once in `src/design-reference.js`. Do not restate it. Do not hardcode one Mermaid theme. [AXI integration](docs/invariants.md#axi-integration).
- Poll wake-path guidance comes only from `POLL_WAKE_PATH_RULES`. [AXI integration](docs/invariants.md#axi-integration).
- The internal brand skill keeps `metadata.internal: true`. The generated skill omits a `version` frontmatter field. [AXI integration](docs/invariants.md#axi-integration).
- `plugin.json` and `skills/lavish` stay in `package.json` `files`. Skill frontmatter stays inside `validateSkillMarkdown`'s allowed shape. An unlinkable plugin client is reported, never thrown. Do not ship `mcp.json`. [Agent Plugins packaging](docs/invariants.md#agent-plugins-packaging).
- Plugin setup runs only on explicit invocation, drops only locations `isStalePluginLocation` attributes to this plugin, and never rewrites unparseable VS Code settings. [Agent Plugins packaging](docs/invariants.md#agent-plugins-packaging).
- Telemetry is best-effort and must never affect CLI behavior. Users opt out with `LAVISH_AXI_TELEMETRY=0`. [Telemetry](docs/invariants.md#telemetry).
- Every artifact-to-chrome message goes through `postArtifactMessage`. The artifact iframe stays sandboxed without `allow-same-origin`. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Every `/artifact/*` response carries the CSP `sandbox` policy matching the iframe, so an escaped popup stays opaque-origin. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- SDK helpers that the browser must call are exported functions in a module `serializeModuleHelpers` inlines. No module-level constants. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Serialized SDK helper modules export only functions. `serializeModuleHelpers` throws on any other export. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Mermaid pan and zoom touch only the live SVG `viewBox`, never the saved artifact. `normalizeMermaidNodeTarget` strips node targets to their fixed shape. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Table-cell annotations name a row or column only when it is provable and stay silent otherwise. `snapshot()` never computes table targets. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- A text annotation's `prompt.selector` names the container, not the selected range. Never target text by selector alone. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Annotation handlers ignore native controls, editable regions, and `data-lavish-action` elements. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- `resetRevisionLegend()` runs only when `replaceArtifactFrame` actually assigns `frame.src`. Reject over-long revision ids and selectors. Lookups use `Map`/`Set`. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- The revision legend's per-row cap derives from `revisionPalette()` length, never a second number. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- A keyboard shortcut that must work in both chrome and the artifact needs a capture-phase listener in both `src/chrome-client.js` and `src/artifact-sdk.js`, and it requires a modifier. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- `MOBILE_SHEET_MEDIA` matches the CSS phone breakpoint, and the collapsed sheet is a `translateY`, never a height change. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- `CHROME_BOOT_FAILSAFE_JS` stays inlined before the `<script src="/chrome-client.js">` tag so the gate escape works when the client script hangs. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- A recoverable first artifact load retries through `ARTIFACT_LOAD_RECOVERY_DELAYS_MS` and then surfaces `setLayoutGateFailure`. `superseded` and `out-of-order` never retry. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Self-paint stays a warning. Never block open and never auto-repair. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- The layout audit fails open. An empty completed pass means repaired. A failed run publishes `complete: false` and no findings. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- The layout audit is severe-only. Scroll dimensions alone are never proof, diagram surfaces are excluded, and a finding needs the same severe root in two samples. [Things to know when editing](docs/invariants.md#things-to-know-when-editing).
- Design-pack manifest `tokens[]` are generated from the pack CSS and `principles.md` from `principles.json`; never edit either by hand. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Built-in packs are read-only and a pack's id (its folder name) never changes; rename touches only the manifest `name`. An import lands only after `validatePack` passes in staging, and pack files are served script-free. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Packs set no universal `box-sizing` rule, style `body` only as `body.deck`, and use no `@import`. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Only an absent `design.pack` falls back to the default pack (`neutral`, or a layer's `defaultPack`), and an absent theme to the pack's default style; an unknown pack or theme is an error. `theme/` is generated, and `snapshots/` is append-only: only `slides/src/snapshots.js` writes it, it never deletes one, and it never hard-links a live deck file. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `theme/` holds only what the deck uses: files reach it only through `copyPackFiles` (`deck theme`, and `topUpTheme` after apply, build and review), never a whole pack folder. Only `syncChartScript` adds or removes a deck's Chart.js tag, and only the one this app writes. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Slide and deck operations from the CLI (`deck slide`, `deck variant`, `deck motion`) and the Edit page's instant edits (`applyInstantEdits`) build the toolbar's `slide-op` or `deck-op` item and go through `commitDirectEdits`; never add a second edit path. An instant edit snapshots first (trigger `edit`), its routes are same-origin guarded (header-less callers too), the chrome relays it only on user activation, and it is refused while a round is pending. Only comments go to the agent; they carry `slide_id`, and a deleted slide's comments are flagged, never dropped. Bound values change only their own element's text (`deck values refresh`). [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `lint.js`, `charts.js` and `values.js` load inside `slide-files.js`'s import cycle, so they import no snapshot module and use no slide-file constant at module level; a CLI run of `deck lint` catches a break (`slides/test/values.test.js`). [Slide decks](docs/invariants.md#slide-decks-this-fork).
- History restore and snapshot routes are same-origin guarded (header-less callers too), and snapshot views are CSP-sandboxed and `realpath`-confined to their folder. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Deck rules merge in `resolveRules` (`slides/src/rules.js`): app defaults, the pack, the author (`<state dir>/preferences.json`), the deck (`deck.json` `rules`). Prefer agent guidelines to new lint lists; lint only mechanical defects. Change rules, structure and references only through `deck rules`, `deck structure` and `deck refs`, and set `SLIDEWRIGHT_STATE_DIR` in any test that lints or builds a prompt. `deck check` exits 5 when it could not measure. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `deck apply` and `deck apply-ops` write only after every untouched slide's content hash matches. Direct edits address slides by `data-slide-id` and are skipped, never guessed, when they no longer match. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `deck remove` only edits the library; Delete moves the folder to `<state dir>/trash/` (`slides/src/trash.js`), and purge, restore and delete-forever touch only entries carrying slidewright's own `trashed.json`, never a symlink. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Every page renders the shared top bar from `appBarStartHtml` (`slides/src/app-nav.js`); a new deck page flips its `DECK_PAGES` flag instead of drawing its own nav. The library only reads deck folders, and its writes and `/deck/<id>/edit` refuse cross-site requests. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `deck present` only reads `deck.html`, keeps the deck DOM intact, and must stay runnable from `file://` offline. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- The deck file is the finished slide: only a slide with step state (`applyStep`, `slides/src/motion.js`) hides anything, step state is per slide, and the Edit page's step preview never saves it. `data-play="still"` (a slide's Off) keeps the build. Motion is CSS or View Transitions only, so duration 0 freezes it. Motion off (a slide's Off, the deck's switch, M) shows every slide finished, reduced motion keeps the steps, and a cycle plays itself only at full motion. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- A split deck's source is `slides/` and deck.html is a build output (`slides/src/slide-files.js`): split round-trips byte for byte, writes go per slide file through `commitSplitDeck` (lock, compare-and-swap, `--base`), numbers come from the build, and only split and join convert a deck. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Present's app window (`POST /api/present/<id>/window`) is same-origin guarded, opens only for a loopback requester and only in `<state>/present-browser`, and any failure falls back to a tab. An open presentation's heartbeat counts as a live connection for idle shutdown. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `/present/*` carries the sandbox CSP without `allow-same-origin`, shares `decoratePresent` with `deck present`, and resolves a deck id only against folders the server already knows. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- `deck poll` persists each response to disk before reading it, never reuses a round number, and decodes TOON with the decoder, never a tabular-header regex. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- slidewright never shares a port, state directory, bin name or `/health` app id with lavish-axi, and never adopts, replaces or signals a `lavish-axi` server. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- Export only reads the deck (a split deck builds first), writes `exports/` (never snapshotted) or `--out` (a GIF recording also uses a temporary folder outside the deck that it removes), and records a `recordNote` history note that never acts as a snapshot. The app exports only through the export panel over the deck view (`deckExportClient`): menus open it, the POST is same-origin guarded, and downloads serve only the default export path (a GIF's names its slide). [Slide decks](docs/invariants.md#slide-decks-this-fork).
- A Google Slides export only creates a new private Drive file with the user's own login (no update, share or delete call), on an explicit action: it starts only from a click in the export panel, never from a link (`?export=` only opens the panel), and the copy is named as derived from its source version. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- New deck "From a prompt" runs no agent: the library queues the first-draft request in the chrome's own queue key (`QUEUED_STORAGE_PREFIX`) and the user sends it. The .pptx import (`POST /api/library/import`, `deck import-pptx`) is same-origin guarded, drained before its 413, bounded by `PPTX_LIMITS`, copies only magic-byte-checked images and reports every loss; a Google Slides link is one read-only Drive export. [Slide decks](docs/invariants.md#slide-decks-this-fork).
- A layer's brand-kit import only reads the brand kit; that layer pack's binaries change only through the layer's own importer script. [Slide decks](docs/invariants.md#slide-decks-this-fork).

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
