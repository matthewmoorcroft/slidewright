// Opening an export in Google Slides: the Google Slides .pptx is uploaded to the user's own Google
// Drive and converted there (Drive's PowerPoint import), with the user's own Google login. Google
// Slides has no HTML or PDF import, and its API cannot draw shadows or gradients, so the converted
// .pptx is the most faithful way in.
//
// Every upload creates a new, private file (files.create; nothing is ever updated, shared or
// deleted), named and described as a derived copy: the HTML deck stays the source of truth, edits
// in Google Slides never flow back, and the next export is another new copy.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { APP_NAME, GOOGLE_QUOTA_PROJECT_ENV, GOOGLE_TOKEN_ENV } from "./identity.js";

export const GOOGLE_SLIDES_MIME = "application/vnd.google-apps.presentation";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const UPLOAD_URL =
  "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,createdTime";
// The narrowest Drive scope that can create a file; cloud-platform lets gcloud mint the token.
export const GOOGLE_LOGIN_COMMAND =
  "gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive.file";
const TOKEN_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

function adcFile(env) {
  if (env.GOOGLE_APPLICATION_CREDENTIALS) return env.GOOGLE_APPLICATION_CREDENTIALS;
  const base =
    process.platform === "win32"
      ? path.join(env.APPDATA || path.join(homedir(), "AppData", "Roaming"), "gcloud")
      : path.join(env.CLOUDSDK_CONFIG || path.join(homedir(), ".config", "gcloud"));
  return path.join(base, "application_default_credentials.json");
}

function signInHelp() {
  return [
    `Sign in to Google once: \`${GOOGLE_LOGIN_COMMAND}\` (keep any scopes your other tools need), or set ${GOOGLE_TOKEN_ENV}`,
    "Or upload the exported .pptx yourself: drive.google.com, New, File upload, then Open with Google Slides",
  ];
}

function gcloudToken() {
  return new Promise((resolve, reject) => {
    execFile(
      "gcloud",
      ["auth", "application-default", "print-access-token"],
      { timeout: TOKEN_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              String(stderr || error.message)
                .trim()
                .split("\n")[0],
            ),
          );
        else resolve(String(stdout).trim());
      },
    );
  });
}

/**
 * The user's Google login: an access token and the quota project to bill the Drive call to.
 * @param {{ env?: NodeJS.ProcessEnv, mintToken?: () => Promise<string> }} [options]
 * @returns {Promise<{ token: string, quotaProject: string }>}
 */
export async function googleCredentials({ env = process.env, mintToken = gcloudToken } = {}) {
  let token = String(env[GOOGLE_TOKEN_ENV] || "").trim();
  if (!token) {
    try {
      token = await mintToken();
    } catch (error) {
      throw new AxiError(
        `No Google login for the upload (${error instanceof Error ? error.message : String(error)})`,
        "AUTH_REQUIRED",
        signInHelp(),
      );
    }
  }
  if (!token) throw new AxiError("No Google login for the upload", "AUTH_REQUIRED", signInHelp());
  let quotaProject = String(env[GOOGLE_QUOTA_PROJECT_ENV] || "").trim();
  if (!quotaProject) {
    try {
      const file = adcFile(env);
      if (existsSync(file)) quotaProject = String(JSON.parse(readFileSync(file, "utf8")).quota_project_id || "");
    } catch {
      // No quota project: Drive bills the login's own project.
    }
  }
  return { token, quotaProject };
}

/**
 * The Google file's name and description, which mark it as a derived copy of the deck.
 * @param {{ title: string, deckName: string, source: string, at: Date }} details
 */
export function copyLabels({ title, deckName, source, at }) {
  const stamp = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return {
    name: `${title} (${APP_NAME} copy, ${stamp}, ${source})`,
    description: `Derived copy, exported by ${APP_NAME} on ${at.toISOString()} from the deck "${title}" (folder ${deckName}), ${source}. The HTML deck is the source of truth: edits made here in Google Slides do not flow back to it, and the next export makes a new copy rather than updating this one.`,
  };
}

async function driveError(response) {
  let message = `${response.status} ${response.statusText}`;
  try {
    const body = await response.json();
    if (body?.error?.message) message = `${response.status}: ${body.error.message}`;
  } catch {
    // Not JSON.
  }
  return message;
}

/**
 * Upload a .pptx to the user's Drive as a new Google Slides file. Never updates, shares or deletes
 * a file.
 * @param {Buffer} bytes the .pptx
 * @param {{ name: string, description: string, credentials: { token: string, quotaProject: string },
 *   fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ id: string, name: string, url: string, created_at: string }>}
 */
export async function uploadAsGoogleSlides(bytes, { name, description, credentials, fetchImpl = fetch }) {
  const headers = {
    authorization: `Bearer ${credentials.token}`,
    ...(credentials.quotaProject ? { "x-goog-user-project": credentials.quotaProject } : {}),
  };
  const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  let start;
  try {
    start = await fetchImpl(UPLOAD_URL, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": PPTX_MIME,
        "x-upload-content-length": String(bytes.length),
      },
      body: JSON.stringify({ name, description, mimeType: GOOGLE_SLIDES_MIME }),
      signal,
    });
  } catch (error) {
    throw new AxiError(
      `Could not reach Google Drive (${error instanceof Error ? error.message : String(error)})`,
      "SERVER_ERROR",
      signInHelp().slice(1),
    );
  }
  if (start.status === 401 || start.status === 403) {
    throw new AxiError(`Google refused the upload (${await driveError(start)})`, "AUTH_REQUIRED", signInHelp());
  }
  const location = start.headers.get("location");
  if (!start.ok || !location) {
    throw new AxiError(`Google Drive did not start the upload (${await driveError(start)})`, "SERVER_ERROR");
  }
  const done = await fetchImpl(location, {
    method: "PUT",
    headers: { ...headers, "content-type": PPTX_MIME },
    body: new Uint8Array(bytes),
    signal,
  });
  if (!done.ok) throw new AxiError(`Google Drive did not take the file (${await driveError(done)})`, "SERVER_ERROR");
  const file = await done.json();
  if (!file?.id) throw new AxiError("Google Drive answered without a file id", "SERVER_ERROR");
  return {
    id: String(file.id),
    name: String(file.name ?? name),
    url: String(file.webViewLink || `https://docs.google.com/presentation/d/${file.id}/edit`),
    created_at: String(file.createdTime ?? new Date().toISOString()),
  };
}

// ---- Reading a Google Slides deck (New deck, From an existing deck) ---------------------------
// Drive exports the deck as a .pptx, which the PowerPoint import reads. This is one read-only GET
// on an explicit user action: nothing is created, changed or shared in Drive.

const EXPORT_TIMEOUT_MS = 2 * 60_000;
// Drive refuses to export a file larger than this.
export const DRIVE_EXPORT_LIMIT_BYTES = 10 * 1024 * 1024;
// drive.file only reaches files this app created, so reading someone's existing deck needs
// drive.readonly (or full drive access).
export const GOOGLE_READ_LOGIN_COMMAND =
  "gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive.file,https://www.googleapis.com/auth/drive.readonly";

function readHelp() {
  return [
    `Sign in to Google with read access to your Drive: \`${GOOGLE_READ_LOGIN_COMMAND}\` (keep any scopes your other tools need), or set ${GOOGLE_TOKEN_ENV}`,
    "Or download it yourself: in Google Slides, File, Download, Microsoft PowerPoint (.pptx), then import that file",
  ];
}

/**
 * The Drive file id in a Google Slides link (docs.google.com/presentation/d/<id>/…, a Drive file
 * or open link), or null when the text is not one.
 * @param {string} input
 */
export function googleSlidesFileId(input) {
  let url;
  try {
    url = new URL(String(input ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !/^(?:docs|drive)\.google\.com$/.test(url.hostname)) return null;
  const match = /^\/(?:presentation|file)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})(?:\/|$)/.exec(url.pathname);
  if (match) return match[1];
  const id = url.searchParams.get("id");
  return url.pathname === "/open" && id && /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
}

/**
 * Export a Google Slides deck from the user's Drive as .pptx bytes. Read-only.
 * @param {string} fileId
 * @param {{ credentials: { token: string, quotaProject: string }, fetchImpl?: typeof fetch }} options
 * @returns {Promise<Buffer>}
 */
export async function exportGoogleSlidesAsPptx(fileId, { credentials, fetchImpl = fetch }) {
  if (!/^[A-Za-z0-9_-]{10,}$/.test(fileId))
    throw new AxiError("That is not a Google Slides file id", "VALIDATION_ERROR");
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(PPTX_MIME)}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        ...(credentials.quotaProject ? { "x-goog-user-project": credentials.quotaProject } : {}),
      },
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    });
  } catch (error) {
    throw new AxiError(
      `Could not reach Google Drive (${error instanceof Error ? error.message : String(error)})`,
      "SERVER_ERROR",
      readHelp().slice(1),
    );
  }
  if (response.status === 401) {
    throw new AxiError(`Google refused the login (${await driveError(response)})`, "AUTH_REQUIRED", readHelp());
  }
  if (response.status === 403 || response.status === 404) {
    const message = await driveError(response);
    if (/exportSizeLimitExceeded|too large/i.test(message)) {
      throw new AxiError(
        `Google Drive will not export a deck this large (${message})`,
        "VALIDATION_ERROR",
        readHelp().slice(1),
      );
    }
    // Drive answers 404 for a file the login cannot see, which is what a drive.file login sees
    // for any deck it did not create.
    throw new AxiError(
      `Google Drive would not share that deck with this login (${message}). The login needs read access to your Drive, and the deck must be one you can open`,
      "AUTH_REQUIRED",
      readHelp(),
    );
  }
  if (!response.ok) {
    throw new AxiError(`Google Drive did not export the deck (${await driveError(response)})`, "SERVER_ERROR");
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > DRIVE_EXPORT_LIMIT_BYTES * 2) {
    throw new AxiError("Google Drive sent more than an exported deck can be", "SERVER_ERROR");
  }
  return bytes;
}
