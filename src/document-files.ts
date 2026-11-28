// Saving a record's file on the user's disk: the stdio package's delivery of
// download_record_document (#94). Only src/index.ts imports this, so the
// server bundle has no code that writes files (tests/server/bundle.test.ts).

import { constants } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { readWholeNumber } from "./config.js";
import type { GraphClient } from "./graph.js";
import type { DocumentDelivery } from "./tools/documents-download.js";
import {
  DEFAULT_DOCUMENT_MAX_BYTES,
  MAX_DOCUMENT_MAX_BYTES,
  readDocument,
} from "./tools/shared/documents.js";

/**
 * DATAVERSE_DOCUMENTS_DOWNLOAD and DATAVERSE_DOCUMENT_MAX_BYTES, which only
 * the stdio package reads: the server takes its limit from its config file
 * and does not look at them. A limit that is set and wrong is a problem, as
 * readWholeNumber reports it.
 */
export function readDocumentDownloadSettings(
  env: Record<string, string | undefined>,
): { enabled: boolean; maxBytes: number; problems: string[] } {
  const maxBytes = readWholeNumber(
    "DATAVERSE_DOCUMENT_MAX_BYTES",
    env.DATAVERSE_DOCUMENT_MAX_BYTES,
    { min: 1, max: MAX_DOCUMENT_MAX_BYTES, unit: "bytes" },
  );
  return {
    enabled: env.DATAVERSE_DOCUMENTS_DOWNLOAD === "true",
    maxBytes: (maxBytes.ok && maxBytes.value) || DEFAULT_DOCUMENT_MAX_BYTES,
    // A limit for a tool that is off is not worth stopping the others for.
    problems:
      maxBytes.ok || env.DATAVERSE_DOCUMENTS_DOWNLOAD !== "true"
        ? []
        : [maxBytes.problem],
  };
}

/**
 * One fixed folder, with no setting to change it.
 *
 * @internal Exported for its tests, which save into a folder of their own.
 */
export function documentFolder(): string {
  return join(tmpdir(), "dataverse-mcp-server");
}

// Characters Windows, macOS or Linux refuse in a name, and control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what this replaces.
const UNSAFE_CHARACTERS = /[/\\:*?"<>|\x00-\x1f\x7f]/g;
const RESERVED_ON_WINDOWS = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
// File systems count bytes, 255 on most; a Cyrillic or CJK letter takes 2 or
// 3 in UTF-8. Well below that, leaving room for " (n)".
const MAX_NAME_BYTES = 200;
const MAX_TRIES = 1000;

/**
 * A name the file system accepts, keeping as much of the original as it can.
 *
 * @internal Exported for its tests: a pure function, checked name by name.
 */
export function safeFileName(name: string): string {
  let safe = name
    .replace(UNSAFE_CHARACTERS, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  if (safe === "") safe = "document";
  if (RESERVED_ON_WINDOWS.test(safe)) safe = `_${safe}`;
  if (Buffer.byteLength(safe) > MAX_NAME_BYTES) {
    const ext = extname(safe);
    const keep = Buffer.byteLength(ext) < 20 ? ext : "";
    const characters = [...safe.slice(0, safe.length - keep.length)];
    // Whole characters only, so that no letter is cut in half.
    while (Buffer.byteLength(characters.join("") + keep) > MAX_NAME_BYTES) {
      characters.pop();
    }
    // The cut may end the stem with a space or a dot, which Windows drops.
    safe = characters.join("").replace(/[\s.]+$/, "") + keep;
  }
  return safe;
}

/**
 * Creates the folder, or checks the one there: a directory of this user,
 * not a link, readable by this user alone. In a shared /tmp another user
 * could have created it first.
 */
async function prepareFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const stats = await lstat(folder);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Cannot save documents: ${folder} is not a directory`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`Cannot save documents: ${folder} belongs to another user`);
  }
  // An existing folder keeps the mode it was created with.
  await chmod(folder, 0o700);
}

/** Opens a new file, never an existing one: `name (1).ext`, `name (2).ext`, … */
async function openNewFile(
  folder: string,
  name: string,
): Promise<{ path: string; handle: FileHandle }> {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 0; n < MAX_TRIES; n++) {
    const path = join(folder, n === 0 ? name : `${stem} (${n})${ext}`);
    try {
      const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0);
      return { path, handle: await open(path, flags, 0o600) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error(
    `Cannot save documents: ${MAX_TRIES} files named like '${name}' already exist in ${folder}`,
  );
}

/** The stdio delivery: the file goes to disk, the result says where. */
export function saveToDisk(
  graph: GraphClient,
  maxBytes: number,
  folder: string = documentFolder(),
): DocumentDelivery {
  return {
    returns: `Saves the file in the system's temporary folder, under dataverse-mcp-server/, and returns its absolute path, size in bytes and MIME type; the content is not returned, so read only what is needed from the saved file. An existing file of the same name is kept: the new one gets ' (1)', ' (2)', … before its extension.`,
    async deliver(document, _request, ctx) {
      await prepareFolder(folder);
      const { path, handle } = await openNewFile(
        folder,
        safeFileName(document.name),
      );
      let size: number;
      try {
        size = await readDocument(
          graph,
          document,
          maxBytes,
          ctx,
          async (chunk) => {
            // writeFile loops until the whole chunk is written.
            await handle.writeFile(chunk);
          },
        );
        await handle.close();
      } catch (err) {
        await handle.close().catch(() => {});
        const removed = await unlink(path).then(
          () => true,
          () => false,
        );
        if (!removed && err instanceof Error) {
          err.message += ` The incomplete file could not be removed: ${path}`;
        }
        throw err;
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              { path, size, mimeType: document.mimeType },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}
