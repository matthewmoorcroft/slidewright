# Neutral

An unbranded design pack for 1280x720 slide decks. Choose it for a deck that should carry no brand at all. It carries no logo, no webfonts and no imagery: system fonts, a quiet slate palette and a single blue accent. The model reads this file as brand context; `SKILL.md` holds the authoring rules.

## Palette

| Role                  | Token                       | Value                             |
| --------------------- | --------------------------- | --------------------------------- |
| Slide ground          | `--slide-bg`                | white                             |
| Dark ground           | `--slide-bg-inverse`        | slate 900 `#0F172A`               |
| Headings              | `--heading`                 | slate 900 `#0F172A`               |
| Body text             | `--text`                    | slate 800 `#1E293B`               |
| Secondary text        | `--text-muted`              | slate 600 `#475569`               |
| Accent                | `--accent`                  | blue 600 `#2563EB`                |
| Cards                 | `--surface`                 | slate 50 `#F8FAFC`                |
| Rules and backdrop    | `--line`, `--deck-backdrop` | slate 200 `#E2E8F0`               |
| Positive and negative | `--positive`, `--negative`  | green 600, red 600                |
| Chart series          | `--chart-1` to `--chart-5`  | blue, green, amber, violet, slate |

Use the accent on at most two elements per slide, and two to four colours per slide in total.

**Colour styles** (select one in `deck.json` with `design.theme`): `light` (Light, the default) and `dark` (Dark). The New deck dialog shows each on the same sample slide.

## Typography

The system UI font for text and the system monospace for code. The type scale uses the same role tokens as every pack: `--fs-display` 64px, `--fs-title` 56px, `--fs-heading` 40px, `--fs-subheading` 20px, `--fs-body` 16px (the floor), `--fs-small` 15px, `--fs-label` 14px and `--fs-caption` 13px.

## Making it yours

- **For one deck:** set `design.tokens` in the deck's `deck.json`, for example `{"--accent": "#0F766E"}`, and run `lavish-axi deck theme <dir>`.
- **For a new brand:** copy this folder, rename it, change `colors_and_type.css`, add `assets/` and `fonts/`, rewrite this README and `SKILL.md`, and run `pnpm run build:designs`. Point a deck at it with `design.pack` set to the folder path, or add it under `designs/` to make it built in.

## Voice

Plain, specific and brief. Name each slide's topic in a few words and state its point in the lead line, prefer numbers to adjectives, and record the source of every number in the deck's references.
