import { AxiError } from "axi-sdk-js";

import {
  APP_NAME,
  CLI_BIN,
  DECK_COMMAND,
  DEFAULT_DECKS_DIR,
  DEFAULT_PORT,
  DESIGNS_DIR_ENV,
  HOSTED_TOKEN_COMMAND_ENV,
  HOSTED_URL_ENV,
  PORT_ENV,
  PRESENT_WINDOW_ENV,
  STATE_DIR_ENV,
  STATE_DIR_NAME,
  USER_PACKS_DIR,
} from "./identity.js";

// Each subcommand loads its module on demand so `deck --help` stays cheap.
const design = async () => import("./design-commands.js");
const library = async () => import("./library-commands.js");
const history = async () => import("./snapshot-commands.js");
// The commands that create or open a deck record it in the library.
const registered = async (result, file) => {
  (await import("./library.js")).registerDeckForFile(file);
  return result;
};
const SUBCOMMANDS = {
  new: async (args) => {
    const result = (await import("./scaffold.js")).runNew(args);
    return registered(result, result.deck);
  },
  add: async (args) => (await library()).runAdd(args),
  remove: async (args) => (await library()).runRemove(args),
  delete: async (args) => (await library()).runDelete(args),
  trash: async (args) => (await library()).runTrash(args),
  list: async (args) => (await library()).runList(args),
  roots: async (args) => (await library()).runRoots(args),
  config: async (args) => (await design()).runConfig(args),
  theme: async (args) => (await design()).runTheme(args),
  packs: async (args) => (await design()).runPacks(args),
  pack: async (args) => (await design()).runPack(args),
  templates: async (args) => (await design()).runTemplates(args),
  template: async (args) => (await design()).runTemplate(args),
  icons: async (args) => (await design()).runIcons(args),
  icon: async (args) => (await design()).runIcon(args),
  design: async (args) => (await design()).runDesign(args),
  lint: async (args) => (await design()).runLint(args),
  rules: async (args) => (await import("./rules-commands.js")).runRules(args),
  structure: async (args) => (await import("./rules-commands.js")).runStructure(args),
  refs: async (args) => (await import("./references.js")).runRefs(args),
  values: async (args) => (await import("./values-commands.js")).runValues(args),
  variant: async (args) => (await import("./apply-ops.js")).runVariant(args),
  slide: async (args) => (await import("./apply-ops.js")).runSlide(args),
  motion: async (args) => (await import("./apply-ops.js")).runMotion(args),
  prompt: async (args) => (await import("./generation-commands.js")).runPrompt(args),
  apply: async (args) => (await import("./apply.js")).runApply(args),
  "apply-ops": async (args) => (await import("./apply-ops.js")).runApplyOps(args),
  "stamp-ids": async (args) => (await import("./review.js")).runStampIds(args),
  split: async (args) => (await import("./split-commands.js")).runSplit(args),
  join: async (args) => (await import("./split-commands.js")).runJoin(args),
  build: async (args) => (await import("./split-commands.js")).runBuild(args),
  round: async (args) => (await import("./round-plan.js")).runRound(args),
  hash: async (args) => (await import("./generation-commands.js")).runHash(args),
  review: async (args) => {
    const result = await (await import("./review.js")).runReview(args);
    return registered(result, result.review);
  },
  poll: async (args) => (await import("./poll.js")).runPoll(args),
  map: async (args) => (await import("./map-annotation.js")).runMap(args),
  renumber: async (args) => (await import("./renumber.js")).runRenumber(args),
  check: async (args) => (await import("./check.js")).runCheck(args),
  present: async (args) => {
    const result = await (await import("./present.js")).runPresent(args);
    return registered(result, result.present);
  },
  "present-window": async (args) => (await import("./present-window.js")).runPresentWindow(args),
  snapshot: async (args) => (await history()).runSnapshot(args),
  snapshots: async (args) => (await history()).runSnapshots(args),
  restore: async (args) => (await history()).runRestore(args),
  diff: async (args) => (await history()).runDiff(args),
  export: async (args) => (await import("./export.js")).runExport(args),
  hosted: async (args) => (await import("./hosted/publish.js")).runHosted(args),
  "import-tellr": async (args) => {
    const result = await (await import("./import-tellr.js")).runImportTellr(args);
    return registered(result, result.deck_html);
  },
  "import-pptx": async (args) => {
    const result = await (await import("./import-pptx.js")).runImportPptx(args);
    return registered(result, result.deck_html);
  },
  "embed-image": async (args) => (await import("./embed-image.js")).runEmbedImage(args),
};

export function deckHelp() {
  return `Usage: ${DECK_COMMAND} <command> [options]

Build, review and iterate on stacked HTML slide decks. A deck is a folder: deck.json (design pack,
theme, token overrides, linked materials), deck.html (every slide, a fixed 1280x720
<div class="slide">, stacked in one file) and theme/ (generated from the design pack). <deck> is
that folder or a file in it.

From a checkout that is not installed (a read-only clone, CI, or a second copy beside your own),
give it a state folder and a port of its own, so your preferences, library, trash and server in
~/${STATE_DIR_NAME} (port ${DEFAULT_PORT}) are never read or changed:
  ${STATE_DIR_ENV}=<scratch dir> ${PORT_ENV}=<free port> node <checkout>/bin/${CLI_BIN}.js deck <command>

Decks and design:
  new <dir> [--title "T"] [--design <pack>] [--theme <name>]
                                   Scaffold a deck; with no --design it uses the default pack,
                                   and with no --theme the pack's default colour style
  config <deck>                    Show the resolved pack, theme, token overrides and materials
  theme <deck>                     Regenerate theme/ after changing deck.json: theme.css and only the
                                   fonts and pictures it and the slides use (apply, build and review
                                   add one a slide starts using)
  packs                            List the built-in design packs
  pack <name|path>                 Show a pack's files, themes, templates and validation result
  templates [--deck <deck>|--design <pack>]   List the pack's slide templates
  template <slug> [--deck <deck>|--design <pack>]   Print a template's slide markup for the deck
  icons [words] [--deck <deck>|--design <pack>] [--limit N]   Search the pack's icons: by file name
                                   and by the pack's aliases (icons model serving), listing the
                                   product icons when nothing matches
  icon <name> [--deck <deck>|--design <pack>]   Print an icon as inline SVG
  lint <deck>                      Check slides against every rules layer: the pack's checks (em
                                   dashes, status labels, source tags, product names, emoji), text
                                   outside any slide and placeholders ({{field}}, TBD, TODO, XX,
                                   text left from the pack's templates) are errors (exit 4);
                                   budgets, titles, sections and versions waiting for a pick are
                                   warnings

Rules, structure and sources (four layers, each overriding the one before: ${APP_NAME} defaults,
the design pack, the author's preferences in <state dir>/preferences.json, the deck's deck.json):
  rules [<deck>] [--author]        The layers that apply and what they add up to
  rules add|remove [<deck>] --author|--deck [--guideline "…"] [--avoid X --use Y]
        [--char C --name N --fix F] [--allow-label L] [--disallow-label L]
        [--profile keynote|workshop] [--titles short|claim] [--max-words N]
                                   Change one layer. --author: every deck this user builds;
                                   --deck: this deck's subject, audience or customer. A guideline is
                                   applied by the agent's judgment; the others are lint checks
  structure <deck> [--from <file|->]
                                   Show or set the deck's sections and subsections, each starting
                                   at a slide id; eyebrows, the agenda and dividers follow it, and
                                   whether the agenda and dividers show is the deck's choice
  refs <deck>                      Each slide's sources (references.json), and those due a recheck
  refs add|remove <deck> --slide <n|id> --source <link> [--claim "…"] [--internal]
        [--checked YYYY-MM-DD]     Record or drop where a slide's claim comes from; sources live
                                   here, never on the slide
  values <deck>                    The deck's bound values: the JSON file deck.json "values" names,
                                   each key's value, the slides that show it, and what is missing,
                                   out of date or unused. A slide binds one as
                                   <span data-value="cost.month">USD 1,250</span>
  values refresh <deck> [--dry-run]
                                   Rewrite every bound value that is out of date (only those bytes;
                                   on a split deck only those slide files). Snapshots first

Design packs (built-in packs are read-only; yours live in ~/${DEFAULT_DECKS_DIR}/${USER_PACKS_DIR} or
$${DESIGNS_DIR_ENV}, and the app's Designs page does the same):
  design duplicate <pack> [--name "My brand"]   Copy a pack into your packs to change it
  design rename <pack> "New name"  Change a pack's display name; its id, and decks using it, stay.
                                   A built-in pack is duplicated first and the copy renamed
  design export <pack> [--out file.zip]   Write the pack as one ZIP (Claude Design / tellr layout)
  design import <file.zip|folder> [--name "Name"]   Add a pack after checking it with the pack rules

Library (the home page \`${CLI_BIN}\` opens lists these):
  list                             Every deck in the library, most recently edited first
  add <dir>                        Add a deck folder (one with a deck.html) to the library
  remove <dir>                     Take a deck out of the library; the folder is untouched
  delete <dir>                     Move the deck folder to the trash (<state dir>/trash); it is
                                   removed for good 30 days after it was deleted
  trash [restore|delete <id>]      List the trash with the days left; restore puts a deck back in
                                   its folder and the library, delete removes it for good now
  roots [add|remove <dir>]         The folders scanned for decks (default ~/Documents/decks)
                                   new, review, present and opening a deck add it automatically

Generate and edit (the agent writes the slides; these commands brief it and apply its output):
  prompt generate <deck> [--brief <file|->]
                                   Print the first-draft brief: rules, the design pack, materials.
                                   A deck made in the app "From a prompt" has its brief in
                                   materials/brief.md and deck.json first_draft set until apply DRAFT
  prompt edit <deck> --op EDIT|ADD|EXPAND [--slides 2-3|<ids>] [--after N|<id>] [--instruction "…"]
                                   Print the context pack for one targeted edit
  apply <deck> --op DRAFT|EDIT|ADD|EXPAND [--slides 2-3|<ids>] [--after N|<id>] [--base <hash,…>]
        [--no-build] [--no-snapshot] --from <file|->
                                   Splice the returned slides in under the edit contract, renumber,
                                   verify untouched slides by content hash, rebuild the review file
  apply-ops <deck> <round> [--dry-run] [--force]
                                   Apply a round's direct edits with no model (the Edit page now
                                   applies its toolbar changes and text edits at once, so only an
                                   older page's round carries them). Items
                                   name slides by data-slide-id; untouched slides are verified by
                                   content hash, then the deck is renumbered and the review rebuilt
  variant <deck> <slide n|id> [--copies 1]
                                   Make more versions of a slide, right after it, to compare in the
                                   review; "Keep this version" there keeps one and apply-ops deletes
                                   the others
  slide delete|duplicate <deck> <slide n|id>
  slide move <deck> <slide n|id> --after <slide n|id> | --to-start | --up | --down
  slide skip <deck> <slide n|id> [--off]
  slide play <deck> <slide n|id> still|steps|cycle
                                   One slide operation now, the same as the review toolbar's and
                                   through the same guarded path: the slide's own styles and chart
                                   scripts go with it, every other slide is verified by content
                                   hash, a split deck writes only what changed. Snapshots first.
                                   play sets how a slide moves (data-play): still is motion off
                                   for it, its build kept so steps or cycle brings it back
  motion <deck> on|off             The deck's motion switch (deck.json motion.enabled), the Edit
                                   page's deck switch and Present's M: off shows every slide
                                   finished, with no build, cycle or morph. Snapshots first
  hash <deck>                      Per-slide content hashes (tellr's normalisation); on a split
                                   deck also each slide's file and its --base hash
  stamp-ids <deck>                 Give every slide a stable data-slide-id (review does this too);
                                   idempotent, and the deck renders exactly as before

One file per slide (so several agents can edit different slides at once):
  split <deck> [--force]           Give each slide its own file: slides/<id>.html (plus optional
                                   <id>.css and <id>.notes.md), the order in deck.json's "slides".
                                   Snapshots first; deck.html, deck.review.html and
                                   deck.present.html become build outputs. Building the unedited
                                   split reproduces deck.html byte for byte
  join <deck>                      Back to one deck.html (snapshots first; .css and notes inlined)
  build <deck> [--present] [--force]   Build deck.html and deck.review.html from the slide files.
                                   Refuses to overwrite a deck.html edited directly since the last
                                   build unless --force (a snapshot keeps it)
  round plan <deck> <round> [--groups 4]
                                   Group a round's comments by slide into disjoint runs of slides
                                   and write one prompt pack per group (.rounds/NNNN.plan/), for
                                   sub-agents working in parallel. Run apply-ops first
  round check <deck> <round>       After the fan-out: only planned slide files changed
  On a split deck, apply writes only the slide files that changed; name slides by id
  (--slides 3f9a1c07, --after 3f9a1c07) and pass --base <hash> (from prompt edit or hash) so a
  slide someone else changed since you read it is refused. --no-build and --no-snapshot leave the
  build to the lead agent.

Review loop:
  review <deck>                    Write deck.review.html: "+ Add a slide here" bars, each slide's
                                   speaker notes (collapsed) under it, a toolbar on each slide
                                   (delete, duplicate, move, skip in presenting, keep a version,
                                   and on every slide Off · Steps · Cycle and a preview of its
                                   build, greyed out on a slide with no motion) and "Edit text"
                                   (or E) to change slide text in place. Those changes apply at
                                   once, each a version with Undo; only comments go to the agent
  poll <deck> [--agent-reply "…" | --agent-reply-file <path|->] [--ack] [--owner <label>] [--takeover]
                                   Wait for the next review round and save it before reading it:
                                   .rounds/NNNN.toon (raw), NNNN.json (parsed), NNNN/ (images).
                                   Re-arms after transient exits and hands back any round not yet
                                   acknowledged; a reply or --ack acknowledges the last round
  map <deck|file.html> <cssLocator>   Resolve an annotation locator to its slide {id,index} or {addAfter};
                                   a comment on a notes panel adds notes: true
  renumber <deck>                  Renumber slides 1..N and re-sync per-slide <style> scopes
  check <deck> [--max-height 720]  Lint, then measure every slide in Chrome: overflow, text
                                   clipped inside a box and text spilling out of one are errors
                                   (exit 4); content slides that leave the frame empty, small
                                   text, wrapping titles and big numbers that wrap (.metric-value,
                                   .hero-value, .one-line) are warnings. Exits 5 when the slides
                                   could not be measured
  embed-image <url|path> [alt]     Print a self-contained <img src="data:..."> snippet

Present:
  present <deck> [--motion | --no-motion]
                                   Write deck.present.html beside the deck: one slide at a time,
                                   fitted to the screen, fonts, images and libraries inlined so it
                                   runs offline from file://. P opens the presenter view (notes,
                                   next step or slide, timer, clock). Next and back walk a slide's
                                   steps (data-step) before leaving it. Motion follows deck.json
                                   motion.enabled (on when absent); the flags override it for this
                                   file (--animations and --no-animations still work), and M turns
                                   it off or on live. Motion off shows every slide finished, as
                                   does a slide's data-play="still"; reduced motion keeps the
                                   steps, with fades. A slide with data-play="cycle" (or deck.json
                                   motion.play "cycle") plays its steps by itself and loops; A
                                   switches the current slide between steps and a cycle. Re-run it
                                   after editing deck.html; deck.html is never changed.
                                   Slides marked data-skip are stepped over. In the app, the
                                   nav's Present page presents deck.html directly (no rebuild)
  present-window [tab|app]         Show or set how the app presents: tab (default) presents in the
                                   same tab, Esc comes back, and hovering Present offers "Present
                                   on another screen"; app opens a window with no address bar or
                                   tabs (Chrome, Chromium or Edge, in a browser profile of its
                                   own). The first key or click goes fullscreen.
                                   $${PRESENT_WINDOW_ENV} wins over the saved setting

Export and import (the app's Export menu on Edit and each library card does the same):
  export <deck> --pdf [--out file.pdf]
                                   One 1280x720 page per slide, in order; skipped slides left out;
                                   text stays text, the deck's fonts and images are embedded
  export <deck> --pptx [--out file.pptx] [--images]
                                   An editable PowerPoint file: text boxes, bullets, shapes and
                                   pictures, speaker notes in the notes pane, skipped slides hidden.
                                   A slide too complex to map is one picture, and the result lists
                                   which (--images: every slide a picture). Google Slides opens it:
                                   upload it to Google Drive, then Open with Google Slides
                                   A slide that builds plays its steps as native animations,
                                   one click per step, and stays editable; a slide whose motion
                                   has no native form (a scene, a morph, a cycle, a spotlight) is
                                   its GIF, and the result lists which went which way and why.
                                   --no-animations: every slide finished. --steps (any format):
                                   a stepped slide becomes a page or slide per step, then the
                                   finished slide. --animated: every slide that moves is its GIF
  export <deck> --gif <slide> [--out file.gif]
                                   The slide's motion as a looping GIF, played as Present plays
                                   it; it opens and ends on the finished slide
                                   Exports go to <deck>/exports/ by default and are noted in History
  import-tellr <export.html|folder> <new-deck>
                                   A new deck, one file per slide, from a tellr HTML export: slide
                                   order, speaker notes (tellr's notes array included) and data-src
                                   kept, the matching design pack picked. Nothing to snapshot
  import-pptx <file.pptx|Google Slides link> <new-deck> [--design <pack>] [--theme <name>] [--title "T"]
                                   A new deck from a PowerPoint (or a Google Slides deck, which
                                   Drive exports as one; a read-only call with your Google login):
                                   the content, not the look. Each slide lands on the pack's cover,
                                   section, content, decision-table or two-column template with its
                                   title, bullets,
                                   links, pictures, tables and speaker notes; hidden slides get
                                   data-skip. Charts, SmartArt, drawn shapes, video and animations
                                   do not carry over: the result and import-report.md list them per
                                   slide, with their text, to rebuild in the first round

Hosted decks (a hosting app holds the deck, so people and agents edit and comment on one live version):
  A deck is in one of two states. Local: this folder is its source (deck.json has no "hosted"
  field). In the app: the app is its source (deck.json "hosted": { url, id }) and its newest
  version is the deck; there is no draft and no separate edit and publish.
  hosted publish <deck> [--url <app>] [--id <id>] [--grant <person>=view|edit|manage,…] [--title "T"] [--note "N"]
                                   Put a local deck in the app: the only way in (\`hosted adopt\` is
                                   another name for it). It uploads deck.html, deck.json, theme/ and
                                   the files its slides use (never snapshots, rounds, exports,
                                   slides/ or materials/) as the first version, with your own token
                                   from ${HOSTED_TOKEN_COMMAND_ENV}, and --note is that version's
                                   one-line note. You become the owner of a new deck. Missing slide
                                   ids are added. From then on the deck changes only in the app
                                   (the MCP tools read_deck, apply_ops, write_slide), and this
                                   folder is a working copy.
                                   A review copy published by an earlier version becomes app-held
                                   when its owner (needs manage) runs this; until then it stays
                                   viewable in the app with a notice, and cannot be changed there.
                                   Refused for a deck already in the app, because a whole-deck
                                   upload would overwrite other people's edits
  hosted pull [<deck>] [--id <id>] [--url <app>] [--force]
                                   Bring this folder to the newest hosted version, for \`check\`
                                   (which needs Chrome, so it runs here, not in the app) and
                                   \`export\`, and to read slides. Refused when the folder has
                                   changes the app lacks (deck.html, deck.json, theme or asset files)
                                   unless --force; a snapshot is taken first. Files you added here
                                   stay; a split deck's slides/ is made again from the pulled
                                   deck.html. With
                                   --id (and --url) it fills an empty folder with someone's deck
  poll <deck> [--all]              On a hosted deck, wait for a comment for your agent that nobody
                                   has taken up and print it; --all also shows comments for
                                   others; --timeout-ms ends the wait. Take it up with the
                                   app's claim_comment tool
  hosted decks [--url <app>]       List the decks in the app that you can see and your access to each.
                                   --url defaults to ${HOSTED_URL_ENV}
  hosted who <deck> [--url <app>]  Who holds what on a hosted deck: the owner, each person and
                                   group, and whether it is open to everyone who can open the
                                   app (needs manage). <deck> is the deck folder, or its hosted
                                   id from \`hosted decks\`; --id names the id outright
  hosted share <deck> [--grant <person|group:name>=view|edit|manage,…] [--open-to-app view|edit|none]
                                   Give people or groups a level (replacing the one they had), or
                                   open the deck to everyone who can open the app (none makes it
                                   private again, the default; never manage). Needs manage. A group's
                                   members come from the hosting app's own directory
  hosted unshare <deck> <person|group:name>…
                                   Take their access away; it ends on their next request. The
                                   owner's access never changes. Needs manage
  hosted remove <deck> --yes       Delete the hosted deck for good: every version and every comment
                                   (your local deck is untouched). Needs manage
  hosted mcp [--url <app>] [--token-command <cmd>] [--name <server>]
                                   Print the MCP endpoint (<app>/mcp) and ready setups for an agent
                                   client: Claude Code with a headersHelper that runs
                                   \`hosted token --header\` on every connection (the token is never
                                   written to a config file), and a fixed URL-plus-bearer setup
                                   that expires with its token
  hosted token --header [--token-command <cmd>]
                                   Run the token command and print {"Authorization":"Bearer …"},
                                   the form a client's headers helper reads
  Agents work through the app's MCP tools. Reviewers (CAN_VIEW): add_comment, reply. A comment
  is for someone (to: @name, for their agent or the person, or nobody; by default your own
  agent, or the owner's when you cannot edit); list_comments and poll show only yours unless
  all. Only the addressed person's agent may claim it; assign_comment hands it on and
  give_to_my_agent takes one for you. Editors
  (CAN_EDIT), in their own agent connected to the same app:
    1. \`poll\` (or list_comments) for open comments; claim_comment the one you take up, so it
       shows as being worked on and signed as your agent. A comment marked flagged was made on
       a slide since deleted or changed, so check it against the slide as it is now
    2. read_deck for the slides and their hashes; change them with apply_ops or write_slide, passing
       the hash you read for every slide you touch. A change is refused only when a slide it
       touches changed since; read it again and repeat. Each change is a version with your name,
       the time, the slides touched and a note (list_versions, restore_version)
    3. check_deck: lint, plus the newest layout findings an editor's Edit page measured (layout_checked
       says whether they are of the current version). When layout_checked is false, have an editor open
       the Edit page, or run \`hosted pull\` then \`check\` here to measure
    4. resolve_comment, with a short note (reopen_comment undoes it)

History (snapshots/ in the deck folder: full copies, never deleted, indexed in INDEX.md):
  snapshot <deck> [--label "sent to the customer"]
                                   Take a snapshot now. \`poll\` takes one before every round and
                                   \`apply\` before it rewrites deck.html, unless nothing changed
  snapshots <deck>                 List snapshots, newest first: when, why, slide count, changes
  snapshots import <deck>          Adopt hand-made deck.*backup*.html files (and BACKUPS.md notes)
                                   as snapshots; the files stay where they are
  restore <deck> <snapshot>        Snapshot the current deck, then restore <snapshot> (an id or a
                                   unique prefix) and rebuild the review file
  diff <deck> <a> [<b>]            Slides changed, added, removed or moved between two snapshots;
                                   <b> defaults to \`current\`. The review's History panel does the same

The loop: \`review <deck>\`, open it with \`${CLI_BIN} <deck>/deck.review.html\`, then \`poll <deck>\` (always
\`${DECK_COMMAND} poll\`, not \`${CLI_BIN} poll\`: it saves every round to .rounds/ before anything reads it).
When a round has direct edits, run \`apply-ops <deck> <round>\` first; then apply the rest to deck.html (a split
deck: its slide files), run \`review <deck>\` again (${APP_NAME} reloads it), and reply with
\`poll <deck> --agent-reply "…"\`. For a large round on a split deck, \`round plan <deck> <round>\` splits the
comments into groups; hand each group's pack to its own sub-agent in parallel (Claude Code: one Agent call per
group in one message; Codex: one \`codex exec\` per group), then \`round check\`, one \`build\`, one \`check\`
and one reply from the lead agent. Run the poll in the foreground, or as a harness background job that
is guaranteed to wake the agent; never detach it with nohup or &.
`;
}

export async function runDeckCommand(args) {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "help") return deckHelp();
  const handler = SUBCOMMANDS[subcommand];
  if (!handler) {
    throw new AxiError(`Unknown deck command: ${subcommand}`, "VALIDATION_ERROR", [`Run \`${DECK_COMMAND} --help\``]);
  }
  return handler(rest);
}
