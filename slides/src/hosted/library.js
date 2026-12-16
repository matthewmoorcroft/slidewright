// The hosted decks the person can see, for the local library to list beside the decks on disk.
// It reads the hosting app the way `deck hosted decks` does: the app's address and a command that
// prints a bearer token, both from the environment. Nothing is configured, or the app cannot be
// reached, and the local library is exactly what it was: it never waits for the hosting app, and a
// failure is said, never thrown.
import { exec } from "node:child_process";

import { HOSTED_TOKEN_COMMAND_ENV, HOSTED_URL_ENV } from "../identity.js";
import { hostedUrl, tokenFromOutput } from "./publish.js";

const TOKEN_COMMAND_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 8_000;
/** The library refreshes every few seconds while open; the hosting app is asked at most this often. */
const KEEP_MS = 30_000;

/** Run the token command without blocking the server. */
function runTokenCommand(command) {
  return new Promise((resolve, reject) => {
    // The platform's own shell (cmd on Windows), since the local library runs wherever the person does.
    exec(command, { encoding: "utf8", timeout: TOKEN_COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, runToken?: (command: string) => Promise<string>, now?: () => number }} [options]
 * @returns {() => Promise<{ configured: false } | { configured: true, url: string, decks: object[], error: string | null }>}
 */
export function createHostedLibrary({
  env = process.env,
  fetchImpl = fetch,
  runToken = runTokenCommand,
  now = Date.now,
} = {}) {
  /** @type {{ at: number, value: object } | null} */
  let kept = null;
  /** @type {Promise<void> | null} */
  let inflight = null;

  async function read() {
    const command = env[HOSTED_TOKEN_COMMAND_ENV];
    let url;
    try {
      url = hostedUrl(undefined, undefined, env);
    } catch (error) {
      return { configured: true, url: "", decks: [], error: error.message };
    }
    if (!command)
      return { configured: true, url, decks: [], error: `Set ${HOSTED_TOKEN_COMMAND_ENV} to list hosted decks` };
    try {
      const token = tokenFromOutput(await runToken(command));
      const response = await fetchImpl(`${url}/api/decks`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body?.decks)) {
        return {
          configured: true,
          url,
          decks: [],
          error: `The hosting app answered ${response.status}; sign in again and retry`,
        };
      }
      return { configured: true, url, decks: body.decks, error: null };
    } catch (error) {
      // A token command's own output can carry secrets: say only that it failed.
      const what = error?.name === "TimeoutError" ? "did not answer in time" : "could not be reached";
      return { configured: true, url, decks: [], error: `The hosting app ${what}` };
    }
  }

  function refresh() {
    inflight ??= read()
      .then((value) => {
        kept = { at: now(), value };
      })
      .finally(() => {
        inflight = null;
      });
  }

  /**
   * What the library shows now, without waiting for the hosting app: the last answer, refreshed in
   * the background when it is older than `KEEP_MS` (30 seconds), or `loading` before the first one. The
   * local library's own decks never wait on a slow token command or an unreachable hosting app.
   */
  return async function hostedLibrary() {
    if (!env[HOSTED_URL_ENV]) return { configured: false };
    if (!kept || now() - kept.at >= KEEP_MS) refresh();
    return kept?.value ?? { configured: true, url: "", decks: [], error: null, loading: true };
  };
}
