import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerContext } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  documentFolder,
  readDocumentDownloadSettings,
  safeFileName,
  saveToDisk,
} from "../src/document-files.js";
import {
  CONTENT,
  CONTENT_URL,
  chunked,
  FILE_NAME,
  fakeGraph,
  LARGE_CONTENT,
  PATH,
  RECORD,
  STORAGE_URL,
} from "./documents-fixtures.js";

const DOCUMENT = {
  driveId: "b!drive-account",
  itemId: "01ITEM",
  name: FILE_NAME,
  size: CONTENT.byteLength,
  mimeType: "application/pdf",
};
const REQUEST = { entity_set: "accounts", id: RECORD, path: PATH };

function context(progressToken?: string) {
  const notifications: unknown[] = [];
  const ctx = {
    mcpReq: {
      ...(progressToken && { _meta: { progressToken } }),
      signal: new AbortController().signal,
      notify: async (n: { params: unknown }) => {
        notifications.push(n.params);
      },
    },
  } as unknown as ServerContext;
  return { ctx, notifications };
}

const POSIX = process.platform !== "win32";

let root: string;
let folder: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "documents-test-"));
  folder = join(root, "dataverse-mcp-server");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function save(
  graph = fakeGraph(),
  progressToken?: string,
  maxBytes = 1024 * 1024,
  document = DOCUMENT,
) {
  const { ctx, notifications } = context(progressToken);
  const result = await saveToDisk(graph, maxBytes, folder).deliver(
    document,
    REQUEST,
    ctx,
  );
  const text = (result.content[0] as { text: string }).text;
  return { saved: JSON.parse(text), notifications, text };
}

describe("safeFileName", () => {
  it.each([
    ["offer.pdf", "offer.pdf"],
    [FILE_NAME, "Offer #1 (100%)_.pdf"],
    ['a/b\\c:d*e?f"g<h>i|j.txt', "a_b_c_d_e_f_g_h_i_j.txt"],
    ["  .hidden. ", "hidden"],
    ["...", "document"],
    ["CON.txt", "_CON.txt"],
    ["line\nbreak.txt", "line_break.txt"],
  ])("%j becomes %j", (name, safe) => {
    expect(safeFileName(name)).toBe(safe);
  });

  // File systems count bytes: 150 Cyrillic letters are 300 of them.
  it("shortens a long name by bytes, on whole letters, and keeps its extension", () => {
    const safe = safeFileName(`${"я".repeat(150)}.docx`);
    expect(Buffer.byteLength(safe)).toBeLessThanOrEqual(200);
    expect(safe).toBe(`${"я".repeat(97)}.docx`);
    expect(safeFileName(`${"a".repeat(300)}.pdf`)).toBe(
      `${"a".repeat(196)}.pdf`,
    );
    // A cut that ends the stem with a space or a dot drops them.
    expect(safeFileName(`${"a".repeat(195)} .....pdf`)).toBe(
      `${"a".repeat(195)}.pdf`,
    );
  });
});

describe("readDocumentDownloadSettings", () => {
  it("is off with the default limit when nothing is set", () => {
    expect(readDocumentDownloadSettings({})).toEqual({
      enabled: false,
      maxBytes: 25 * 1024 * 1024,
      problems: [],
    });
  });

  it("reads both variables, and only 'true' turns it on", () => {
    expect(
      readDocumentDownloadSettings({
        DATAVERSE_DOCUMENTS_DOWNLOAD: "true",
        DATAVERSE_DOCUMENT_MAX_BYTES: "1048576",
      }),
    ).toEqual({ enabled: true, maxBytes: 1_048_576, problems: [] });
    expect(
      readDocumentDownloadSettings({ DATAVERSE_DOCUMENTS_DOWNLOAD: "1" })
        .enabled,
    ).toBe(false);
  });

  // A wrong limit for a tool that is off does not stop the other tools.
  it("ignores a wrong limit while download is off", () => {
    expect(
      readDocumentDownloadSettings({ DATAVERSE_DOCUMENT_MAX_BYTES: "25MB" })
        .problems,
    ).toEqual([]);
  });

  it.each(["0", "25MB", "2000000000"])("reports a limit of %j", (value) => {
    expect(
      readDocumentDownloadSettings({
        DATAVERSE_DOCUMENTS_DOWNLOAD: "true",
        DATAVERSE_DOCUMENT_MAX_BYTES: value,
      }).problems,
    ).toEqual([
      expect.stringContaining(`DATAVERSE_DOCUMENT_MAX_BYTES=${value}`),
    ]);
  });
});

describe("saveToDisk", () => {
  it("lives in one fixed folder under the system's temporary folder", () => {
    expect(documentFolder()).toBe(join(tmpdir(), "dataverse-mcp-server"));
  });

  it("saves the file's exact bytes, readable by this user alone", async () => {
    const { saved, text } = await save();
    expect(saved).toEqual({
      path: join(folder, "Offer #1 (100%)_.pdf"),
      size: CONTENT.byteLength,
      mimeType: "application/pdf",
    });
    expect(new Uint8Array(readFileSync(saved.path))).toEqual(CONTENT);
    // Windows keeps no owner, group and other bits: Node reports 0o666 and
    // 0o777 there.
    if (POSIX) {
      expect(statSync(saved.path).mode & 0o777).toBe(0o600);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
    }
    // The result says where the file is, never what it holds.
    expect(text).not.toContain(Buffer.from(CONTENT).toString("base64"));
  });

  it("leaves an existing file of the same name unchanged", async () => {
    mkdirSync(folder, { mode: 0o700 });
    const existing = join(folder, "Offer #1 (100%)_.pdf");
    writeFileSync(existing, "keep me");
    const first = await save();
    const second = await save();
    expect(readFileSync(existing, "utf-8")).toBe("keep me");
    expect(first.saved.path).toBe(join(folder, "Offer #1 (100%)_ (1).pdf"));
    expect(second.saved.path).toBe(join(folder, "Offer #1 (100%)_ (2).pdf"));
  });

  it.skipIf(!POSIX)("tightens a folder created with a wider mode", async () => {
    mkdirSync(folder);
    chmodSync(folder, 0o755);
    await save();
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  it("leaves no partial file when the file arrives short", async () => {
    const graph = fakeGraph({
      [STORAGE_URL]: () => chunked(CONTENT.slice(0, 100)),
    });
    await expect(save(graph)).rejects.toMatchObject({ reason: "truncated" });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("leaves no partial file when the download fails", async () => {
    const graph = fakeGraph({
      [STORAGE_URL]: () => new Response("nope", { status: 500 }),
    });
    await expect(save(graph)).rejects.toMatchObject({ reason: "status" });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("reports progress when the request asked for it, and only then", async () => {
    const asked = await save(fakeGraph(), "token-1");
    expect(asked.notifications).toEqual([
      {
        progressToken: "token-1",
        progress: CONTENT.byteLength,
        total: CONTENT.byteLength,
      },
    ]);
    const silent = await save();
    expect(silent.notifications).toEqual([]);
  });

  it("saves a file that arrives in many chunks, reporting progress as it goes", async () => {
    const graph = fakeGraph({ [STORAGE_URL]: () => chunked(LARGE_CONTENT) });
    const { saved, notifications } = await save(
      graph,
      "token-2",
      4 * 1024 * 1024,
      { ...DOCUMENT, size: LARGE_CONTENT.byteLength },
    );
    expect(new Uint8Array(readFileSync(saved.path))).toEqual(LARGE_CONTENT);
    const progress = (notifications as { progress: number }[]).map(
      (n) => n.progress,
    );
    expect(progress.length).toBeGreaterThan(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(LARGE_CONTENT.byteLength);
  });

  // The size Graph reported was under the limit, the content is not.
  it("stops a file that grows past the limit, and leaves nothing behind", async () => {
    const graph = fakeGraph({ [STORAGE_URL]: () => chunked(LARGE_CONTENT) });
    await expect(save(graph, undefined, 1024 * 1024)).rejects.toMatchObject({
      reason: "too-large",
    });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("does not send the Graph token to the storage host", async () => {
    const requests: { url: string; authorization?: string }[] = [];
    await save(fakeGraph({}, requests as never));
    expect(requests.find((r) => r.url === STORAGE_URL)?.authorization).toBe(
      undefined,
    );
    expect(requests.find((r) => r.url === CONTENT_URL)?.authorization).toBe(
      "Bearer graph-token",
    );
  });
});
