// The slide app's identity. "slidewright" is the working name, so every user-facing string that
// needs the name or the command reads it from here and a later rename stays a change to this file.
// The port, state directory, env vars and /health app id are part of the identity too: they keep
// this app from ever finding, adopting, replacing or stopping a lavish-axi install on the machine.
export const APP_NAME = "slidewright";
export const CLI_BIN = "slidewright";
export const DECK_COMMAND = `${CLI_BIN} deck`;
// What /health reports as `app`. A server answering with any other app id (Lavish's own is
// "lavish-axi") is a foreign listener, never used, replaced or stopped.
export const SERVER_APP_ID = CLI_BIN;
export const DEFAULT_PORT = 4390;
export const STATE_DIR_NAME = ".slidewright";
export const PORT_ENV = "SLIDEWRIGHT_PORT";
export const STATE_DIR_ENV = "SLIDEWRIGHT_STATE_DIR";
// The deck library's default root (where the home page's "New deck" puts decks), and the folder
// it falls back to under the home directory.
export const DECKS_DIR_ENV = "SLIDEWRIGHT_DECKS_DIR";
export const DEFAULT_DECKS_DIR = "Documents/decks";
// Your own design packs (duplicated, renamed or imported ones): a folder inside the default deck
// library root unless this variable names another. Built-in packs never change.
export const DESIGNS_DIR_ENV = "SLIDEWRIGHT_DESIGNS_DIR";
export const USER_PACKS_DIR = "_designs";
// The browser mark: a slide frame with a drawn rule, used as the favicon and beside the wordmark.
// It is the app's own mark; a design pack is a deck option, never the app's brand.
export const APP_MARK_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect x='2' y='6' width='28' height='20' rx='4' fill='%23f5c451'/><path d='M8 13h16M8 19h10' stroke='%2325221f' stroke-width='2.6' stroke-linecap='round'/></svg>";
// How the app presents a deck: `tab` (the default) presents in the same tab, `app` opens a browser
// app window with no address bar or tabs. The variable wins over the saved setting
// (`deck present-window`).
export const PRESENT_WINDOW_ENV = "SLIDEWRIGHT_PRESENT_WINDOW";
// The Chromium binary for that app window, when it is not an installed Chrome, Chromium or Edge.
export const PRESENT_BROWSER_ENV = "SLIDEWRIGHT_PRESENT_BROWSER";
// Google Slides export uploads with the user's own Google login: an access token from this
// variable, else `gcloud auth application-default print-access-token`. The quota project billed
// for the Drive call comes from the second variable, else the gcloud credentials file.
export const GOOGLE_TOKEN_ENV = "SLIDEWRIGHT_GOOGLE_ACCESS_TOKEN";
export const GOOGLE_QUOTA_PROJECT_ENV = "SLIDEWRIGHT_GOOGLE_QUOTA_PROJECT";
// `deck hosted` publishes to a hosting app for review: its URL, and a command that prints a bearer
// token for the person publishing (raw, or JSON with an `access_token` field), so the token is
// never typed, printed or stored.
export const HOSTED_URL_ENV = "SLIDEWRIGHT_HOSTED_URL";
export const HOSTED_TOKEN_COMMAND_ENV = "SLIDEWRIGHT_HOSTED_TOKEN_COMMAND";
