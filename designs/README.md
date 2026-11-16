# Design packs

A design pack is everything a deck needs to look like a brand: tokens, fonts, logos, icons, slide templates and the written rules the model follows. Packs use the design-system bundle format that Claude Design exports and tellr imports, so one pack can drive this app, tellr and Claude Design alike.

| Pack      | What it is                                                                                                                               |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `neutral` | Unbranded, on system fonts, with every shared layout. The default whenever a deck names no pack, and the starting point for a new brand. |

More built-in packs come from a layer (a top-level folder with a `layer.json` and its own `designs/`) or from the gitignored `designs-local/` folder; see [Layers and local packs](#layers-and-local-packs).

A deck selects a pack, a theme and token overrides in its `deck.json`; see the README's deck configuration section.

## Layout

```
<pack>/
  _ds_manifest.json      name, version, description, globalCssPaths, tokens[], templates[], themes[], fonts[], brandFonts[]
  colors_and_type.css    :root tokens and @font-face rules
  slides.css             the slide frame, scaffolds and components (listed in globalCssPaths)
  README.md              the brand manual; its first heading names the pack
  SKILL.md               authoring rules for slides in this pack
  principles.json        design principles and the checks `deck lint` runs (optional)
  principles.md          generated from principles.json by `pnpm run build:designs`; never edited
  icon-aliases.json      product icons by product, and search words no icon file is named after (optional)
  templates/<slug>/index.html   one slide layout per template
  assets/                logos, motifs, icons and other imagery
  fonts/                 webfonts and their licence
```

These tellr importer rules apply, and `slides/test/design-packs.test.js` enforces them for every built-in pack:

- `_ds_manifest.json` sits at the pack root and is a JSON object.
- Tokens come only from `colors_and_type.css` and the CSS files in `globalCssPaths`, never from other CSS. `pnpm run build:designs` regenerates the manifest's `tokens[]` from that CSS so the two never disagree, and `pnpm run check` fails when they drift.
- Binary files import only from `assets/` and `fonts/`; a template preview may also sit at `templates/<slug>/.thumbnail` or `preview.<ext>`.
- Each template entry is `templates/<slug>/index.html` and exists.
- No symlinks, path escapes, backslashes, control characters, or paths that differ only in case. No EPS, ZIP, AI, ASE or ICO files.
- The type scale is declared as `--fs-*` tokens with px values.

This app adds a small contract of its own so that the authoring rules and templates work with any pack. A template whose big number must stay on one line gives it the `metric-value`, `hero-value` or `one-line` class, and `deck check` warns when it wraps. Every pack defines the semantic tokens in `REQUIRED_TOKENS` and styles the component classes in `CORE_CLASSES` (both in `slides/src/design-packs.js`). CSS uses no `@import`, because a deck's theme joins the pack's stylesheets into one file.

## Icon aliases

`deck icons <words>` (and the Designs page's icon search) matches icon file names, which miss what people call a product: a kit may have no file named for a product it covers. `icon-aliases.json` fills the gap. `products[]` (`{ product, icon }`) names each product icon by its product, and `deck icons` lists them when a search finds nothing. `aliases[]` (`{ terms, icons, note }`) sends search words to icons: a query matches an alias when it names every word of one of its `terms`, or the term names every word of the query ("serving" finds "model serving"). The alias's icons come first, then the name matches, and its `note` says why, such as that the kit has no logo for a product and none should be drawn. Every icon named must be one of the pack's own icons; the pack checks refuse the file otherwise.

## Colour styles

A pack's `themes[]` are its colour styles: `{ name, label, description, default, aliases, tokens }`. `name` is what `deck.json` records and never changes; `label` is what people see ("Light"); `default: true` marks the style a deck gets when it names none (at most one); `aliases` are earlier names that still resolve, so renaming or retiring a style never breaks a deck; `tokens` overrides the pack's semantic tokens. `deck.sampleTemplate` names the template the New deck dialog and the pack's Designs page render in every style, so people see how a slide looks before they choose. Name a pack's styles the way its brand does, and declare only styles the brand defines: every built-in pack offers Light and Dark. A new pack's styles show up in both pickers with no code change.

## Design principles

`principles.json` says how to use the pack, in a shape both people and the lint can read. Tools that read Markdown as context (tellr, Claude Design) read `principles.md` beside it, and the authoring prompts include both the rules and each colour's meaning. It is an extra file at the pack root, so the bundle stays importable.

| Field        | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`    | `1`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `summary`    | One sentence, shown on the pack's card and in the New deck dialog                                                                                                                                                                                                                                                                                                                                                             |
| `highlights` | Three to five short lines for the card                                                                                                                                                                                                                                                                                                                                                                                        |
| `sections[]` | `{ id, title, rules[], do[], dont[] }`: layout and use of space, density, typography, colour, icons, naming                                                                                                                                                                                                                                                                                                                   |
| `colors[]`   | `{ token, name, meaning }`: what each colour means across a deck                                                                                                                                                                                                                                                                                                                                                              |
| `type[]`     | `{ token, role }`: what each `--fs-*` size is for                                                                                                                                                                                                                                                                                                                                                                             |
| `checks`     | What `deck lint` checks: `characters[]` (`{ char, name, fix }`), `statusLabels` (`allowed[]`, `disallowed[]`), `sourceTags[]`, `terms[]` (`{ avoid, use }`), `density` (`wordsPerSlide`, `wordsPerBlock`, `bulletsPerList`, `wordsPerBullet`, `wordsPerCell`, `clausesPerBlock`, `stepsPerSlide`), `emoji`, and `layout` (`fillHeight`, `fillWidth`, `minTextPx`, `minContrast`, `mixedMidTones`: what `deck check` measures) |

Every token the principles name must be defined by the pack. `deck lint <deck>` reports each finding by slide; banned characters, labels, source tags, names and emoji are errors, density over budget a warning. Speaker notes are never checked. A pack's principles are the second of four rules layers: the author's preferences and the deck's own `deck.json` rules layer over them in the same `checks` shape (the README's Deck rules section).

A pack sets how step builds move while presenting with `--motion-duration`, `--motion-ease`, `--motion-distance`, `--motion-stagger` and `--motion-dim` (the opacity of earlier steps under `data-spotlight`), and morphs with `--morph-duration`; a pack that sets none gets the app's defaults. The mechanics (which step shows what) belong to the app, not the pack: every generated `theme.css` carries them after the pack's CSS.

Every built-in pack carries the flow components (`.flow`, `.flow-node`, `.flow-arrow`, `.flow-group`, `.flow-group-label`) and a `flow` template, so diagrams can be built in HTML and keep their text editable in PowerPoint; a new pack should do the same.

## Your own packs

Built-in packs are read-only. Your own live in `_designs` in the deck library root (`~/Documents/decks/_designs`, or `SLIDEWRIGHT_DESIGNS_DIR`) and resolve by folder name like a built-in. The folder name is the pack's id and never changes; the manifest's `name` is its display name.

```bash
slidewright design duplicate neutral --name "Acme brand"   # a copy you can change
slidewright design rename acme-brand "Acme brand 2026"          # decks using acme-brand keep working
slidewright design export acme-brand --out acme-brand.zip       # one ZIP, the bundle at its root
slidewright design import acme-brand.zip                        # or a folder; checked before it lands
```

Renaming a built-in pack duplicates it first. A duplicate or import whose name you did not type takes one no listed pack shows (`Neutral copy 2`, `Neutral 2`), so the New deck dialog never lists two packs under one name. Import accepts a ZIP with the bundle at its root or in one top folder, regenerates only the derived files (`tokens[]`, `principles.md`), and refuses a package that breaks the rules above. `slidewright deck design …` is the same command; the app's Designs page does all four.

## Resolution

A deck's `design.pack` is a pack id (`neutral`, then the layer's and your own packs) or a folder path relative to the deck (`./brand`). With no `deck.json`, or no `design.pack` in it, the deck uses the default pack: `neutral`, or the `defaultPack` a layer names. An unknown name is an error rather than a silent fallback.

## Adding a pack

For your own brand, duplicate a pack (above) and edit the copy. For a new built-in, copy `neutral/`, change its tokens, add assets and fonts, rewrite `README.md`, `SKILL.md` and `principles.json`, then run `pnpm run build:designs` and `slidewright deck packs`. Keep packs small: SVG for logos and marks, compressed raster for photography, and only the font files the pack declares.

## Layers and local packs

A built-in pack comes from one of three roots, searched in this order, and the first to hold a name wins (so a layer never replaces a core pack):

1. `designs/` in the core checkout.
2. The `designs/` folder of each layer: a top-level folder holding `layer.json`, `{ "name": "<layer>", "packs": "designs", "defaultPack": "<pack>" }`. `packs` names the folder of packs (it must stay inside the layer) and `defaultPack` is optional; the first layer whose default exists makes it the pack a deck gets when it names none.
3. `designs-local/`, a gitignored folder of packs kept on one machine. It needs no `layer.json`.

All three load as read-only built-ins and pass the same `validatePack` rules. `pnpm run build:designs` regenerates `tokens[]` and `principles.md` for every pack it can load, in all three. A layer may also carry `examples/`, `scripts/`, `test/` and a `NOTICE`; the core loads none of those. `pnpm run test:core` runs the test suite on a copy of the tree without any layer or local folder, to prove the core stands alone.
