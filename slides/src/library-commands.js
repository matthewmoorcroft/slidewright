// `deck add`, `deck remove`, `deck delete`, `deck trash`, `deck list` and `deck roots`: the deck
// library from the command line.
import { AxiError } from "axi-sdk-js";

import { parseArgs } from "./args.js";
import { APP_NAME, CLI_BIN, DECK_COMMAND } from "./identity.js";
import { addDeck, addRoot, libraryRoots, listLibrary, removeDeck, removeRoot } from "./library.js";
import { deleteForever, listTrash, purgeTrashQuietly, restoreDeck, TRASH_DAYS, trashDeck } from "./trash.js";

function oneFolder(args, command) {
  const { positional } = parseArgs(args);
  if (positional.length !== 1) {
    throw new AxiError(`${command} takes one deck folder`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} ${command} <deck-dir>\``,
    ]);
  }
  return positional[0];
}

export function runAdd(args) {
  const added = addDeck(oneFolder(args, "add"));
  return { ...added, help: [`Run \`${CLI_BIN}\` to open the ${APP_NAME} library`] };
}

export function runRemove(args) {
  return {
    ...removeDeck(oneFolder(args, "remove")),
    help: [
      "The deck folder is untouched; `deck add` puts it back in the library",
      `To move the folder to the trash instead, run \`${DECK_COMMAND} delete <deck-dir>\``,
    ],
  };
}

export function runDelete(args) {
  const trashed = trashDeck(oneFolder(args, "delete"));
  return {
    ...trashed,
    help: [
      `Moved to the trash; it is removed for good after ${TRASH_DAYS} days`,
      `Run \`${DECK_COMMAND} trash restore ${trashed.id}\` to put it back`,
    ],
  };
}

export function runTrash(args) {
  const { positional } = parseArgs(args);
  const [action, id, ...extra] = positional;
  const usage = [`Run \`${DECK_COMMAND} trash [restore|delete <id>]\``];
  if (!action) {
    const trash = listTrash().map(({ id, title, dir, deleted_at, days_left }) => ({
      id,
      title,
      dir,
      deleted_at,
      days_left,
    }));
    return {
      trash,
      help: [
        `Decks are removed for good ${TRASH_DAYS} days after they were deleted`,
        ...(trash.length ? [`Run \`${DECK_COMMAND} trash restore <id>\` to put one back`] : []),
      ],
    };
  }
  if (!id || extra.length > 0 || (action !== "restore" && action !== "delete")) {
    throw new AxiError("trash takes restore or delete and one trash id", "VALIDATION_ERROR", usage);
  }
  return action === "restore" ? restoreDeck(id) : deleteForever(id);
}

export function runList(args) {
  parseArgs(args);
  purgeTrashQuietly();
  const decks = listLibrary().map(({ title, slides, pack, theme, edited, dir }) => ({
    title,
    slides,
    design: theme ? `${pack}/${theme}` : pack,
    edited,
    dir,
  }));
  return { decks, roots: libraryRoots(), help: [`Run \`${CLI_BIN}\` to browse them in the ${APP_NAME} library`] };
}

export function runRoots(args) {
  const { positional } = parseArgs(args);
  const [action, folder, ...extra] = positional;
  const usage = [`Run \`${DECK_COMMAND} roots [add|remove <folder>]\``];
  if (!action) return { roots: libraryRoots() };
  if (!folder || extra.length > 0 || (action !== "add" && action !== "remove")) {
    throw new AxiError("roots takes add or remove and one folder", "VALIDATION_ERROR", usage);
  }
  return action === "add" ? addRoot(folder) : removeRoot(folder);
}
