# slidewright

Build, review, present and export slide decks with your AI agent. You ask Claude Code or Codex for a deck, comment on the slides in your browser, and the agent applies each round of comments. Then you present it full screen or export it to PDF, PowerPoint or Google Slides. Everything runs on your machine; a deck is a folder of HTML and JSON files with its own history.

## Install

You need:

- **Node.js 22 or newer.**
- **pnpm.** Run `corepack enable` (it ships with Node), or `brew install pnpm`.
- **Google Chrome.** `deck check`, PDF and PowerPoint export, and the Present window use it.

Then:

```sh
git clone https://github.com/matthewmoorcroft/slidewright.git
cd slidewright
pnpm install
pnpm run install-cli
```

`install-cli` puts a small `slidewright` launcher in `~/.local/bin` that runs this checkout. If that folder is not on your `PATH`, it prints the line to add to your shell configuration. Use `pnpm run install-cli -- --bin-dir <folder>` for another folder, and `node scripts/install-cli.js --uninstall` to remove it.

To update later, run `git pull && pnpm install` in the checkout.

### Try a test build

To try a branch, a tag or an open pull request before it is merged, build it beside your checkout and point `slidewright` at it:

```sh
pnpm run install-cli -- --ref pr/9              # pull request 9
pnpm run install-cli -- --ref <branch>          # a branch
pnpm run install-cli -- --ref v0.2.0-rc.1       # a tag
pnpm run install-cli -- --ref stable            # the newest release tag (vX.Y.Z, never a release candidate)
```

`--ref` fetches the ref from `origin` (`--remote <name>` picks another remote; a branch that exists only in your checkout also works), makes a git worktree in `~/.slidewright/builds/<ref>` (a `/` in the ref becomes `__`), runs `pnpm install` and the build there, and links your checkout's `designs-local/` and `examples-local/` into it so local packs and decks still load. Your checkout stays on its branch. The build carries its commit in its version, so a `slidewright` server that is already running with the same version number is replaced by the test build. `slidewright --version` shows the version, the ref and the commit, for example `0.1.79 (pr/9, 1a2b3c4)`.

To switch back, run `pnpm run install-cli` in your checkout (its own build again), or `--ref stable` for the newest release. Delete a build you no longer need with `git worktree remove ~/.slidewright/builds/<ref>`.

**Connect your agent** once:

```sh
slidewright setup hooks
```

This tells Claude Code, Codex, OpenCode and GitHub Copilot CLI about slidewright when a session starts. Restart the agent afterwards. For VS Code, Cursor or the Copilot CLI plugin list, run `slidewright setup plugin` instead.

**Google Slides (optional).** Export to Google Slides and import from a Google Slides link use your own Google login. Sign in once with the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (`brew install --cask google-cloud-sdk`):

```sh
gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive.file,https://www.googleapis.com/auth/drive.readonly
```

`drive.file` lets slidewright create the new private copy in your Drive; `drive.readonly` lets it read a deck you import from a link. Without a login, export still writes the `.pptx` and says so.

## Your first deck

1. In Claude Code or Codex, ask: _"Use slidewright to make a six-slide deck about &lt;topic&gt; and open it for review."_
2. The deck opens in your browser. Click any text or element, write a comment and press **Send to Agent**. The agent applies the round and the page reloads with the change.
3. **Present** in the top bar plays the deck in the same tab, at the slide you were on; the first key or click goes full screen (P opens the presenter view). Hover **Present** (or tab to it) for **Present on another screen**, which opens the presentation in a new window on your other display, or a window you can drag if the browser cannot place one. Its toolbar only presents: motion is set on the Edit page and exports are made from the deck view, and **Exit** (or Esc) ends the presentation and takes you back to where you were. `deck present-window app` brings back the old behaviour of a separate app window with no address bar. **Export** (on the Edit page and on each library card) opens the export panel over the deck and makes a PDF or PowerPoint file, or a Google Slides copy, without leaving it.

Without an agent, run `slidewright` to open the library and use **New deck**. For a finished example, open [`examples/cleaner-air`](examples/cleaner-air/README.md), a 17-slide deck with charts, an architecture diagram and the pack's main layouts.

## Use with an AI agent

After `slidewright setup hooks` (see Install), ask in plain language. For example:

- "Use slidewright to make an eight-slide product update from `materials/brief.md`."
- "Open this deck for review and wait for my comments."
- "Apply the latest review round, check the deck, and prepare it to present."

slidewright does not run an agent itself. Keep your agent session open while reviewing so it can receive and apply each round.

## Use the app

Run:

```sh
slidewright
```

This opens the deck library in your browser.

1. **Create or open a deck.** New deck can start with starter slides, queue a first draft from a prompt, or import content from PowerPoint or a Google Slides link.
2. **Edit and review.** The Edit page lets you change text, move or duplicate slides, skip slides, turn a slide's motion off or on and preview it, and send comments to the agent. The agent listens with `slidewright deck poll <deck>` and saves each review round before applying it.
3. **Present.** The Present page runs the current deck in the same tab (or, from the hover choice, a window on another screen), with presenter notes and skipped slides handled automatically.
4. **Export.** The Export menu on the Edit page and on each library card opens the export panel over the deck. It creates PDF and PowerPoint files in the deck's `exports/` folder, and a Google Slides export creates a new private file in your Drive using your own Google login. PowerPoint and Google Slides exports keep the deck's motion: a slide that builds plays its steps as native animations on its editable shapes, and a slide whose motion has no native form there becomes its animated GIF. The panel shows progress, the result (with which slides went native and which went GIF, and why), the Google Slides link, downloads and recent exports. An old `/deck/<id>/export` link opens the panel on the Edit page.

The library also provides deck history, trash, design packs, and quick links to Edit, Present, and Export.

## Use the command line

These are the commands most people need:

```sh
slidewright deck new talks/demo --title "Quarterly review" --design neutral
slidewright deck review talks/demo
slidewright deck poll talks/demo
slidewright deck check talks/demo
slidewright deck present talks/demo
slidewright deck export talks/demo --pdf
slidewright deck export talks/demo --pptx
```

`deck check` measures every slide in Chrome and checks it against the deck's rules. It exits 0 when the deck passes, 4 when it finds errors, and 5 when it could not measure the slides at all (usually no Chrome). A brand-new deck exits 4 until you replace the starter slides' sample text; that is expected.

Useful direct edits:

```sh
slidewright deck slide duplicate talks/demo 3
slidewright deck slide move talks/demo 4 --after 1
slidewright deck slide skip talks/demo 6
slidewright deck slide play talks/demo 5 still
slidewright deck motion talks/demo off
```

**Numbers from a data file.** A deck can take its figures from a JSON file so they stay in step with the source. Add `"values": "materials/values.json"` to the deck's `deck.json`, bind a number on a slide as `<span data-value="cost.month">USD 1,250</span>`, then:

```sh
slidewright deck values talks/demo           # each value, the slides that show it, and what is out of date
slidewright deck values refresh talks/demo   # rewrite the out-of-date numbers (snapshots first)
```

**Slides that move.** A slide that explains a process can build step by step while you present. When an agent drafts or revises a deck, it builds explainer slides (an architecture, a flow, ordered steps, state that changes over time, a before and after) step by step by default, and names them in its reply so you can press **Off** on any; the `architecture` template already builds lane by lane. Mark the parts in the order they arrive; the deck file stays the finished slide, so the Edit page, `deck check` and every export see the whole thing:

```html
<div class="lane" data-step="1">…</div>
<!-- arrives at step 1 -->
<div class="lane-link" data-step="2" data-effect="draw">…</div>
<!-- rise (default), fade, draw, draw-down, grow, slide-out -->
<div class="row" data-step="1" data-step-out="3">…</div>
<!-- on the slide for steps 1 and 2 only -->
```

In Present, → / space / a clicker walk the steps before the next slide, ← steps back and lands on the finished previous slide, and the presenter view shows "step 2 of 5" with the next step in its preview. A scene can change with the step in plain CSS: the slide carries `data-step-now` and `data-before` (the steps still to come), so `#slide-4[data-before~="3"] .marker { left: 40% }` places something until step 3. `data-spotlight` on a slide settles earlier steps back while the build runs. Two slides that show the same picture in two states can **morph**: give the parts the same `data-morph="name"` on both slides and put `data-transition="morph"` on the second, and moving between them glides each part to its new place and size (`data-morph-text` on a part holding text keeps the text sharp while its box changes). A scene whose parts move between containers per step (a row leaving one table for another) takes `data-step-transition="morph"` on its slide: what is not shown then takes no space, and each step glides what moved. Motion is on unless `deck.json` says `"motion": { "enabled": false }` (the Edit page's deck switch, or `deck motion talks/demo off`). `deck present --no-motion` turns it off for one file (`--no-animations`, its earlier name, still works), and **M** turns it off or on live. Motion off means still: every slide shows finished, with no build, cycle or morph, and → moves a slide at a time. A viewer who asks for reduced motion keeps the steps, with fades instead of movement.

A stepped slide plays as **steps** (you walk it, back and forth) or on a **cycle** (it plays its steps by itself and starts again, and → moves on to the next slide). Put `data-play="cycle"` or `data-play="steps"` on a slide, or set the deck's default with `"motion": { "play": "cycle", "every": 1500 }` (how long each step holds, in milliseconds; a slide can say `data-play-every="900"`, and `data-hold4="3"` holds step 4 three times as long; the finished slide holds twice as long unless it says otherwise). In Present, **A** switches the current slide between steps and a cycle until you leave it. A cycle plays only at full motion: with reduced motion it is steps you walk, and with motion off it shows finished, so nothing moves on its own. A PDF shows each slide finished. PowerPoint and Google Slides exports are **Animated** by default: a stepped slide that only shows and hides parts keeps its editable shapes and plays each step as one click of native animations (rise as Float In, fade as Fade, draw and draw-down as Wipe, grow as Zoom, slide-out as Fly In, and `data-step-out` as the matching exit), with the deck's duration and stagger. A slide whose motion has no native form becomes its animated GIF, which plays in a slide show but is not editable: a scene whose CSS changes between steps, a morph scene or a morph into the slide, a cycle, a spotlight, a slide that exports as one picture, and in Google Slides a draw (Google turns a Wipe into a Fade), while rise plays as Fade there because Google has no Float. A skipped slide never becomes a GIF. The export panel and `deck export` list which slides went native and which went GIF, and why. Pick **No animations** (`--no-animations`) for every slide finished and editable, or **Steps as slides** (`--steps`) for a PDF page or a PowerPoint slide per step, ending on the finished slide, which keeps the speaker notes; a slide that cycles exports finished then. `--animated` makes every slide that moves its GIF. For motion outside Present, **Animated GIF** in the export panel (or `deck export --gif 4`) records a slide as Present plays it, as a looping GIF that opens on the finished slide, so a still view such as a print or PowerPoint for the web still shows it whole. `deck check` also measures a stepped slide at each earlier step and names the step a defect is at (a reflowing scene can run off the frame only at step 2), and `deck lint` counts a stepped slide's words at its busiest step, warns about a build of more than six steps (the `stepsPerSlide` budget), and warns about motion the deck cannot freeze: SVG `<animate>`, `requestAnimationFrame`, `element.animate()` and animation libraries keep moving with motion off and export whatever frame they are on.

On the Edit page, every slide has the same motion group in its own toolbar, beside **Edit text** and **Move down**, about the motion within that slide: **Off · Steps · Cycle** says how it plays, and **‹ Step 2 of 5 ›** and **▶ Play** preview its build in place. **Off** is `data-play="still"`: Present shows the slide finished, with no build, cycle or morph into it, and exports and GIF recordings treat it as finished. Its build stays in the slide, so **Steps** or **Cycle** brings it back exactly. `deck slide play talks/demo 5 still|steps|cycle` makes the same change from the command line. A slide with no motion of its own shows **Off**, with the rest greyed out and "No motion"; ask the agent for a build in a comment. A morph between two slides is not shown in the slide toolbar: Present plays it, and the deck's switch turns it off. Above slide 1, **Deck motion On · Off** is the deck's own switch, the same as Present's **M** and `deck motion talks/demo on|off`, and it lists the slides with a build as links, so you can find what the agent animated. With the deck's motion off, each slide keeps its own setting and its toolbar says "Off for this deck". The preview writes nothing: the slide holds at a step on the page, outlined, until you step past its end, press **Edit text** or reload, and clicking a slide while it plays stops it at that step. A comment made on a slide held at a step tells the agent the step: its target reads `{ type: slide-step, slide_id, step: 2, steps: 5 }`, so "at this step the arrow should already be there" is understood. There is no control for timing, effects or order; ask the agent for those in a comment. A slide's toolbar always stays on one line: when a tag or a narrow window leaves too little room, the tags shorten ("Skipped in presenting" becomes "Skipped") and the buttons used least (Move up, Move down, Move after…, Duplicate, the step preview, Delete) move into a **More** menu, in the same order every time. Nothing is removed, and everything works from the menu as it does from the bar. **Move after…** lists the places the slide can go; picking one moves it at once, with no confirmation, and the "Last change" note's **Undo** takes it back.

**The Edit page's own changes apply at once; only comments go to the agent.** Delete, duplicate, move, **Skip in presenting**, **Keep this version**, a slide's **Off · Steps · Cycle**, **Deck motion On · Off** and **Edit text** need no judgement, so a click applies them to the deck straight away, with no model, and the page updates in place, where you were, with no loading card (text edits save together when you press **Done editing** or **E**). Each one is a version: a snapshot of the deck as it was is taken first, a note at the bottom left says what changed, and its **Undo** brings that version back (older ones are in **History**). Your comments stay queued until you send them, and they belong to the slide, not its number: move a slide after commenting on it and the comment still reaches the agent on that slide, which works on the deck as it is when you send. If you delete a slide you commented on, the agent is told the slide is gone and asks you what you want. While the agent is applying a round, a change is refused with "Your agent is working on round N: try again when it replies", and nothing is changed.

**Work on a deck with colleagues through a hosting app.** A deck is in one of two states. _Local_ is every deck above: its folder is the source. _In the app_ means a layer's small hosting app holds the deck and is its source: its newest version is the deck, and people and agents edit and comment on that one live deck, with no draft and no separate publish step. `deck hosted publish talks/demo --grant colleague@example.com=view` is the only way in: it uploads the built deck as the first version with your own login (the URL from `SLIDEWRIGHT_HOSTED_URL` or `--url`, a bearer token from the command in `SLIDEWRIGHT_HOSTED_TOKEN_COMMAND`), and `deck hosted decks` lists what you can see. Access follows tellr's model: the first publisher owns the deck and always manages it, and each colleague, or each group of them, gets `view` (read and comment), `edit` (also resolve comments and change the deck in the app through its MCP tools) or `manage` (also change who has access and remove the deck); the highest level a person holds, directly or through a group, wins, and anyone with none is told the deck does not exist. `deck hosted share talks/demo --grant colleague@example.com=edit,group:reviewers=view` gives access (a group's members come from the hosting app's own directory, asked on every request), `deck hosted unshare talks/demo colleague@example.com group:reviewers` takes it away on the person's next request, `deck hosted who talks/demo` lists who holds what, and `deck hosted share talks/demo --open-to-app view` opens the deck to everyone who can open the app (`none` makes it private again, which is the default; `manage` is never offered). `deck hosted remove talks/demo --yes` deletes the deck in the app with its versions and comments; your folder stays. Agents with `manage` do the same through the MCP tools `who_has_access` and `share_deck`. Colleagues' agents read the deck through the app's MCP door at `<app>/mcp` (`list_decks`, `list_slides`, `read_slide`) and leave feedback there: `add_comment` and `reply` (any level that can view) sign each comment with the person's name and anchor it to a slide id and the version they read. `list_comments` filters by status, slide or author; `resolve_comment` and `reopen_comment` need `edit`. An editor's own loop, in an agent connected to the app, is in the next two paragraphs. Comments are kept across versions and never deleted (until the deck itself is removed); one made on a slide that has since been deleted or changed comes back flagged (`anchor.state` is `deleted` or `changed`), so you can check it against the slide as it is now. Colleagues without an agent use the app's pages in a browser, which are the same pages you use locally. `/` is the library, the same cards as your local one, listing the decks they can see; a deck opens on its Edit page (`/deck/<id>/edit`), the same chrome and review build as your local Edit page for viewing, commenting and presenting, and, for anyone with `edit` or `manage`, the slide toolbar and text editing too (see below): clicking an element opens the annotation card, and pressing its Comment button posts one shared comment at once, signed with the person's name and anchored to the slide and the element (there is no queue and no Send step). The Conversation panel lists everyone's comments with author, time, slide, replies and resolution, with Reply for anyone who can view and Resolve or Reopen for `edit`; a comment an agent has claimed shows whose agent took it up and can still be resolved; it follows new comments and each new version of the deck without a reload, and flags a comment whose slide has since changed or gone. Someone with `edit` or `manage` on a deck the app holds gets the local toolbar on that page: delete, duplicate, move, skip, motion and Edit text apply at once, with no draft, as one new version for everyone, signed with their name and a note saying what changed, and the page of everyone else follows it within a few seconds; a page whose editor is in the middle of **Edit text** waits instead, says the deck changed, and catches up when they press **Done editing** (if that save is refused because the slide changed, the page keeps their words in view until they press Refresh). A change is refused, and nothing is saved, when a slide it touches changed since the page showed it (reload to see the new one); a slide that only moved can still be changed from an older page. **Undo** takes back your own latest change as a new version, until anyone else changes the deck; older versions are in History. A viewer sees the page with no toolbar, and anything that needs judgement (a rewrite, a new slide) stays with the agents' MCP tools. The page has no Designs, and no export or publish: a hosted deck changes only through the MCP tools and this toolbar. A review copy left by an older slidewright stays view-only. Present opens the presentation from the Edit page or the library. The deck's own scripts run in a sandboxed frame and cannot call the app; a comment is taken from the frame only while the person is clicking or typing in it. The pages answer "No such deck" for a deck the person cannot see. Your local library also lists the hosted decks you can see in a Hosted decks section, when `SLIDEWRIGHT_HOSTED_URL` and `SLIDEWRIGHT_HOSTED_TOKEN_COMMAND` are set; each card opens on the hosting app, and a hosting app that cannot be reached leaves the local library as it was. A hosting app built apart from this repository (a bundle) must keep `chrome.css`, `chrome-client.js` and `library.css` beside its server file, or name their folder with the server's `assetsDir` option.

**Export from the hosting app.** When the hosting app has headless Chrome beside it, the Export menu on a hosted deck's Edit page builds a PDF, a PowerPoint file or a GIF in the app with the same exporter the local Export button uses, from the deck's current version, and downloads it. It is open to anyone who can see the deck, takes a moment for a big deck or a GIF (the page shows its progress), and the app keeps the file for ten minutes. An app without Chrome shows no Export menu. Google Slides export stays local, since it uploads with your own Google login.

**Connect an agent client to the hosting app.** `deck hosted mcp [--url <app>] [--token-command <command>] [--name <server>]` prints the endpoint (`<app>/mcp`) and the setup lines to copy; its output owns the exact text, so run it rather than copy from here. For Claude Code it prints a `claude mcp add-json` line and the same server as a `.mcp.json` block, with a `headersHelper` that runs `deck hosted token --header`. That command runs your token command (the one `hosted publish` uses) and prints `{"Authorization":"Bearer <token>"}`, and Claude Code runs it again on every connection and after a 401 or 403, so the token is fetched fresh and never written to a config file, and a short-lived token that expires mid-session is replaced. The helper has 10 seconds, and in a project `.mcp.json` Claude Code asks you to trust the folder before it runs. The token command comes from `SLIDEWRIGHT_HOSTED_TOKEN_COMMAND` in the shell that starts Claude Code, or from `--token-command`, which puts that command (never a token) in the helper. `hosted mcp` also prints a generic URL-plus-bearer setup for other clients, with a warning that a token typed into a config is fixed and expires. `deck hosted token` without `--header` refuses, so a token is never echoed into a session.

**Once the app holds the deck.** `deck hosted publish talks/demo [--note "…"]` (`deck hosted adopt` is another name for it) makes the app the deck's source, with `--note` as that version's one-line note (a new deck makes you its owner): deck.json gains `"hosted": { "url": "…", "id": "…" }` and the app's newest version is the deck. A deck without that field is local and behaves exactly as before. A copy that an earlier version published as a review copy (the folder stayed its source) is viewable in the app with a notice until its owner, who needs `manage`, runs `deck hosted publish` again; that turns it into the app-held deck, and a publish by anyone else is refused. From then on agents change the deck in the app, through the MCP tools its editors (`edit` or `manage`) can call: `read_deck` (each slide's id, hash and markup), `apply_ops` (the same items as `deck apply-ops`: move, delete, duplicate, skip, play, text edits, the motion switch), `write_slide` (replace a slide's markup, or add a slide), `check_deck` (the lint, plus the layout findings an editor's browser last measured on the deck's Edit page: the app runs no browser, so the measurement is only as new as the last time an editor had that page open, and `layout_checked` is true only for the deck's current version), `list_versions` and `restore_version` (goes back as a new version, deleting nothing). The app runs one write at a time per deck, in the order they arrive, and refuses a change only when a slide it touches changed since the hash the agent read, so edits to different slides never collide. Every change is a version with its author, time, slides touched and a one-line note; a version stores its own `deck.html` and shares unchanged theme and asset files with earlier ones. The record `meta.json` is written last, so a write that fails part way leaves the previous version current. Where the storage has a real conditional write, a second instance running this code is refused instead of overwriting a deck. A cloud storage volume has none (its Files API ignores `If-Match` and can only create a file that does not exist yet), so there the app must run as one instance: its queue serialises every change, and a second copy, or an older build, must stop before the new one starts writing. Your folder becomes a working copy, so changes made in it are not sent to the app: `deck hosted pull talks/demo` brings it to the newest version (a snapshot first; refused when the folder has changes the app lacks (in `deck.html`, `deck.json`, the theme or an asset) unless `--force`; files you added here stay, and a deck split into slide files has its `slides/` made again from the pulled `deck.html`), then `deck check` and `deck export` run there as usual, and `deck hosted pull <folder> --id <id>` fills an empty folder for a colleague. A second `deck hosted publish` is refused for a deck in the app, because it would overwrite other people's edits. `deck poll talks/demo` on a deck in the app waits for a new open comment for your agent instead of a review round (`--all` also shows comments meant for others), and also returns, as `local_notes`, any note typed on the folder's own local Edit page, which never goes to the app (`deck poll talks/demo --ack` marks those notes handled). Every comment is for someone, its `to`: a person to read it, that person's agent to act on it, or nobody. `add_comment` takes `to` (`@name`, the part before the @ of one person the deck names, or a full address; `nobody`) and `for` (`agent`, the default, or `person`); with no `to` the comment is for the writer's own agent, or the owner's when the writer cannot edit, and a comment written before this existed reads as the owner's agent's. The person must have access: view for a comment to read, edit for one for their agent (a person who has access only through a group is addressed by typing their address, since the app cannot list a group's members). `list_comments` and the poll return only the comments for you unless `all`. An agent takes a comment up with `claim_comment`, which succeeds only for the addressed person's agent (a refusal names who it is for), marks it as being worked on and signs it with whose agent took it (`release_comment` gives it up; a claim nobody has touched for two hours can be taken over, by the same address rule). `assign_comment` hands a comment to someone else by `@name`, starting it open again for them and keeping every past addressee in `to_history`; its writer, its addressee, the agent holding it and a manager may do that. `give_to_my_agent` makes a comment meant for you, or for nobody, one for your own agent. On the hosted Edit page the annotation card has a To field (type `@name`, suggestions come from the deck's grants; blank means your own agent, or the owner's if you cannot edit), and a thread shows who it is for with Give to my agent and Hand on buttons. `resolve_comment` finishes a comment and links the version the fix made (the newest one the resolver published since taking it up, or `version`); the person who wrote a comment can reopen it even with view access only. Comments stay anchored to slide ids and versions, and come back flagged when their slide changed or went. **History in the app.** People with `edit` or `manage` open it from the History item in the Edit page's top bar (`<app>/deck/<id>/history`; off for viewers, who are refused): it lists the versions newest first with author, time, note and the slides each touched, thinned by age so an agent's many saves stay readable (every version from today; the newest of each hour for yesterday, of each day for the past week, of each week for the past month and of each month before that; each period opens to list the versions it left out, and nothing is deleted), `?version=N`, for any stored version, shows each touched slide as the version before had it beside how that version left it, and a button there restores the version as a new one (the same as `restore_version`; it is refused with a message when someone changed the deck since the page was drawn, and nothing is deleted). Viewers and people with no access are refused, and the page runs no script: a restore is a form post, refused when it comes from another site. The Edit page you open from the folder of an app-held deck shows a notice with a link to the deck's Edit page in the app: notes typed on the local page go only to your own agent (they are never sent to the app), and shared comments are made on the app's page. The local page has no slide toolbar or add bars, and `deck slide` and the other direct-edit commands refuse the folder, because the app's copy is the deck.

Agents also use `prompt generate`, `prompt edit`, `apply`, and `apply-ops` (for a round that still carries toolbar changes, from an Edit page opened before they applied at once) to draft slides and process review rounds. See every command and flag with:

```sh
slidewright deck --help
```

## Design packs

A design pack supplies themes, fonts, assets, templates, icons, and writing rules. Choose one when creating a deck. Built-in packs are read-only; custom packs live in `~/Documents/decks/_designs` by default, or in `SLIDEWRIGHT_DESIGNS_DIR`.

`neutral` is the default: an unbranded pack on system fonts. Add your own packs, or install a layer that ships more (see below). Each pack has a Light and a Dark colour style. Use the app's **Designs** page to duplicate, rename, import or export a pack, or the command line:

```sh
slidewright deck packs                                        # the installed packs and their colour styles
slidewright deck design duplicate neutral --name "My brand"   # your own copy to change
slidewright deck design rename my-brand "Team brand"
slidewright deck design export my-brand --out my-brand.zip
slidewright deck design import my-brand.zip
```

### Layers and local packs

The core ships only `neutral`. Two optional places add more built-in (read-only) packs, and the core works the same without either:

- **A layer** is a top-level folder holding a `layer.json` (`{ "name": "…", "packs": "designs", "defaultPack": "…" }`) and a `designs/` folder of packs. Drop one into the checkout and its packs are listed, and its `defaultPack` replaces `neutral` as the pack a deck gets when it names none. A layer can also carry its own `examples/`, `scripts/`, `test/` and `NOTICE`.
- **`designs-local/`** is a gitignored folder of packs that stay on one machine (a customer's look, say). Its packs load like a layer's. A pack with the same name as a core pack never replaces it.

Format and rules: [designs/README.md](designs/README.md). Run `pnpm run test:core` to run the tests on a copy of the tree without any layer or local folder, and `pnpm run check:core` to check that the core tree carries no brand assets, customer names, internal links or secrets.

A checkout that holds a private layer can guard its pushes: `node scripts/layer-push-guard.js --install` adds a pre-push hook, shared by every worktree of the checkout, that refuses to send any commit holding a layer folder, `designs-local/` or `examples-local/` (even one a later commit removed) to a remote not named private. Name a private remote, or a whole owner, with `git config --add slidewright.privateRemote https://github.com/<owner>/`.

## Work on slidewright

Install dependencies and build once:

```sh
pnpm install
pnpm run build
```

During development:

```sh
pnpm test
pnpm run lint
pnpm run typecheck
pnpm run format:check
pnpm run check
```

`pnpm run check` runs the build, lint, formatting check, type check, tests, and generated-file freshness checks.

`pnpm run record:demo` records a walkthrough GIF of the app from `examples/cleaner-air` and `examples/streaming-motion` in headless Chrome, written by the app's own GIF writer to `docs/media/how-it-works.gif` (add `-- --frames <dir>` to keep every screenshot, `-- --out <file>` to write elsewhere). The core does not commit the GIF; a layer may.

Project layout:

- `slides/` contains deck commands, app pages, export logic, and slide tests.
- `src/` contains the shared CLI, server, review client, and agent integration.
- `designs/` contains built-in design packs.
- `test/` contains shared CLI and server tests; `slides/test/` contains deck tests.
- `docs/invariants.md` records architecture and safety rules. Read the relevant section before changing an area.

To run from the checkout without the launcher, use `node bin/slidewright.js` in place of `slidewright`. A second checkout, a read-only checkout or a CI job should use its own state directory, port and deck library, set on every command:

```sh
SLIDEWRIGHT_STATE_DIR=/tmp/slidewright-state \
SLIDEWRIGHT_PORT=4477 \
SLIDEWRIGHT_DECKS_DIR=/tmp/slidewright-decks \
node bin/slidewright.js
```

Run one test file with Node's test runner, for example:

```sh
node --test slides/test/cli.test.js
```

## Credits and licence

slidewright is a fork of [lavish-axi](https://github.com/kunchenguid/lavish-axi) by Kun Chen, extended to build, review and present slide decks. It is released under the MIT licence: [LICENSE](LICENSE) keeps lavish-axi's copyright notice and applies to this whole repository. [NOTICE](NOTICE) lists the other projects and formats it builds on, and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists the bundled third-party software. slidewright is not affiliated with or endorsed by the lavish-axi project.
