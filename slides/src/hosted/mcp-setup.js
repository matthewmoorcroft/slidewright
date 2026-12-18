// `deck hosted mcp` and `deck hosted token --header`: connect an agent client to the hosting app's
// MCP door. A client that supports a headers helper (Claude Code's `headersHelper`) runs
// `deck hosted token --header` on every connection, so the bearer token is fetched fresh from the
// person's token command and never written to a config file; a fixed header is the fallback and
// expires with its token.
import { CLI_BIN, DECK_COMMAND, HOSTED_TOKEN_COMMAND_ENV } from "../identity.js";

export const DEFAULT_MCP_SERVER_NAME = CLI_BIN;

/** The one JSON object a headers helper prints: nothing else may reach stdout, or the client rejects it. */
export function authorizationHeaderJson(token) {
  return JSON.stringify({ Authorization: `Bearer ${token}` });
}

/** A POSIX shell word for `text`: bare when plain, else single-quoted with embedded quotes closed and re-opened. */
export function shellQuote(text) {
  const word = String(text);
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The setup text `deck hosted mcp` prints. It never contains a token: the helper section names the
 * command that fetches one, and the fixed-header section shows a placeholder.
 * @param {{ endpoint: string, name?: string, tokenCommand?: string }} options
 */
export function mcpSetupText({ endpoint, name = DEFAULT_MCP_SERVER_NAME, tokenCommand }) {
  const helper = `${DECK_COMMAND} hosted token --header${tokenCommand ? ` --token-command ${shellQuote(tokenCommand)}` : ""}`;
  const server = { type: "http", url: endpoint, headersHelper: helper };
  const mcpJson = JSON.stringify({ mcpServers: { [name]: server } }, null, 2);
  const addJson = `claude mcp add-json --scope user ${shellQuote(name)} ${shellQuote(JSON.stringify(server))}`;
  const fixedAdd = `claude mcp add --transport http ${shellQuote(name)} ${shellQuote(endpoint)} --header 'Authorization: Bearer <token>'`;
  const tokenSource = tokenCommand
    ? "The helper runs the token command given with --token-command."
    : `The helper runs the command in ${HOSTED_TOKEN_COMMAND_ENV}, so the shell that starts Claude Code must have it set (or run this command again with --token-command).`;
  return [
    `MCP endpoint: ${endpoint}`,
    "",
    "Claude Code (recommended): the token is fetched fresh on every connection and never written to a config file.",
    "Either run:",
    `  ${addJson}`,
    "or put this in .mcp.json (Claude Code asks you to trust the folder before it runs the helper):",
    ...mcpJson.split("\n").map((line) => `  ${line}`),
    tokenSource,
    "Claude Code runs the helper at session start and on reconnect, and again after a 401 or 403, so a short-lived token that expires mid-session is replaced. The helper has 10 seconds to finish.",
    "",
    "Any other MCP client: connect to the endpoint with a header of Authorization: Bearer <token>.",
    `  ${fixedAdd}`,
    "Warning: a token typed into a config like this is fixed, and a short-lived token (an SSO or cloud one) expires, after which the client gets 401 until you replace it. Use a client that runs a headers helper where you can, and never commit a token.",
  ].join("\n");
}
