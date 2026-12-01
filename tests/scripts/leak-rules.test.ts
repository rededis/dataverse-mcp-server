import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The rules of scripts/scan-commits.sh (#231), with the real
// Betterleaks on a scratch repository: the pre-push tests replace it with a
// stub, so only here do the rules themselves run. Skipped without Betterleaks
// on PATH; the Leak rule tests step in ci.yml runs it with the pinned binary
// the Leak scan step fetched.

const REPO = resolve(__dirname, "../..");

const hasBetterleaks = (process.env.PATH ?? "")
  .split(delimiter)
  .some((dir) => dir && existsSync(join(dir, "betterleaks")));

// The CI step sets it: there a missing binary is an error, not a skip.
if (process.env.LEAK_RULES_REQUIRED === "1" && !hasBetterleaks) {
  throw new Error("LEAK_RULES_REQUIRED is set, but betterleaks is not on PATH");
}

// Built at run time: written out in this file, a high-entropy GUID would fail
// the scan of this repository itself.
const REAL_LOOKING = ["3f9a1c7e", "5b2d", "4e8f", "a6c0", "9d7b1e3f5a2c"].join(
  "-",
);
const PLACEHOLDER = "33333333-3333-3333-3333-333333333333";
// Microsoft's public Power Platform app id, the one GUID allowed by value.
const POWER_PLATFORM_APP = "58e835ab-2e39-46a9-b797-accce6633447";
const TERM = "zorblax";
// Built at run time for the same reason: an environment host.
const HOST = ["acme-sandbox", "crm4", "dynamics", "com"].join(".");

let work: string;

function run(
  command: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number; output: string } {
  const result = spawnSync(command, args, {
    cwd: work,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: work,
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
    encoding: "utf8",
  });
  return {
    status: result.status ?? 1,
    output: result.stdout + result.stderr,
  };
}

function git(...args: string[]): string {
  const { status, output } = run("git", args);
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${output}`);
  return output;
}

/** Commits one file; returns the commit's sha. */
function commitFile(file: string, content: string, message: string): string {
  writeFileSync(join(work, file), `${content}\n`);
  git("add", file);
  git("commit", "--quiet", "-m", message);
  return git("rev-parse", "HEAD").trim();
}

/** The scan over the whole history, with the terms given. */
function scan(terms: string): { status: number; output: string } {
  return run("bash", ["scripts/scan-commits.sh", "betterleaks", "HEAD"], {
    PRIVATE_TERMS: terms,
  });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "dataverse-mcp-leak-rules-"));
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  mkdirSync(join(work, "scripts"));
  cpSync(
    join(REPO, "scripts/scan-commits.sh"),
    join(work, "scripts/scan-commits.sh"),
  );
  cpSync(join(REPO, ".betterleaks.toml"), join(work, ".betterleaks.toml"));
  git("add", ".");
  git("commit", "--quiet", "-m", "tools");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe.skipIf(!hasBetterleaks || process.platform === "win32")(
  "leak scan rules",
  { timeout: 30_000 },
  () => {
    it("passes placeholders and the Power Platform app id", () => {
      commitFile(
        "ok.txt",
        `"${PLACEHOLDER}" "${POWER_PLATFORM_APP.toUpperCase()}"`,
        "placeholders",
      );

      const { status, output } = scan(TERM);

      expect(output).not.toContain("scan-commits: guid");
      expect(status).toBe(0);
    });

    it("flags a high-entropy GUID in any case and next to any letter, by file, line and commit only", () => {
      const lower = commitFile("lower.txt", `id: ${REAL_LOOKING}`, "lower");
      const upper = commitFile(
        "upper.txt",
        `x\nid: ${REAL_LOOKING.toUpperCase()}`,
        "upper",
      );
      // Next to a letter or `_`, where \b would not match, and right after a
      // placeholder, sharing the comma with it.
      const joined = commitFile(
        "joined.txt",
        `attr_${REAL_LOOKING}.json\nkey${REAL_LOOKING}x\n${PLACEHOLDER},${REAL_LOOKING}`,
        "joined",
      );

      const { status, output } = scan("");

      expect(status).not.toBe(0);
      expect(output).toContain(
        `scan-commits: guid in lower.txt:1, commit ${lower}`,
      );
      expect(output).toContain(
        `scan-commits: guid in upper.txt:2, commit ${upper}`,
      );
      for (const line of [1, 2, 3]) {
        expect(output).toContain(
          `scan-commits: guid in joined.txt:${line}, commit ${joined}`,
        );
      }
      expect(output.toLowerCase()).not.toContain(REAL_LOOKING);
      expect(output).toContain("the term rule is left out");
    });

    it("flags a term in any case in a diff and in a message, without its text", () => {
      const inDiff = commitFile(
        "notes.txt",
        `a ${TERM.toUpperCase()} b`,
        "notes",
      );
      const inMessage = commitFile(
        "other.txt",
        "clean",
        `subject\n\nbody with ${TERM}`,
      );

      // Indented in the list: the blanks around a term are not part of it.
      const { status, output } = scan(`# a comment\n\n  ${TERM}  \n`);

      expect(status).not.toBe(0);
      expect(output).toContain(
        `scan-commits: private-term in notes.txt:1, commit ${inDiff}`,
      );
      expect(output).toContain(
        `scan-commits: private-term in the message of commit ${inMessage}, line 3`,
      );
      expect(output.toLowerCase()).not.toContain(TERM);
    });

    it("prints a host finding without its line or the commit message", () => {
      const sha = commitFile(
        "env.txt",
        `url = https://${HOST}/ ${TERM}`,
        `subject\n\nbody with ${TERM}`,
      );

      const { status, output } = scan("");

      expect(status).not.toBe(0);
      expect(output).toContain(
        `scan-commits: dataverse-environment-host in env.txt:1, commit ${sha}`,
      );
      expect(output).not.toContain(HOST);
      expect(output.toLowerCase()).not.toContain(TERM);
    });

    it("does not print the term list when a term is not a valid regex", () => {
      commitFile("notes.txt", "clean", "clean");

      const { status, output } = scan(`${TERM}(\nquxsecond\n`);

      expect(status).not.toBe(0);
      expect(output).toContain("the GUID and term scan could not run");
      expect(output.toLowerCase()).not.toContain(TERM);
      expect(output).not.toContain("quxsecond");
    });
  },
);
