import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

// The pre-push hook (#167) against a real git push to a local bare
// repository. Betterleaks itself is replaced by a stub that records what it
// was given: the tests cover which commits the hook hands over, the term rule
// it builds (#231) and what it does with the result, not the rules, which CI
// runs for real.

const REPO = resolve(__dirname, "../..");

// What the hook and the script run, besides betterleaks. The tests give git
// a PATH with these alone, each as a wrapper around the one found on this
// machine: wherever they are installed, and whatever else is installed next
// to them, the stub or its absence is what the hook finds.
const TOOLS = [
  "git",
  "sh",
  "bash",
  "cat",
  "mktemp",
  "cp",
  "sed",
  "paste",
  "awk",
  "rm",
  "grep",
];

// The tools the hook checks for before it scans.
const REQUIRED = ["betterleaks", "bash"] as const;
type Required = (typeof REQUIRED)[number];

/** The absolute path of a command on this process's PATH. */
function locate(command: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, command);
    if (dir && existsSync(candidate)) return candidate;
  }
  throw new Error(`${command} is not on PATH`);
}

// What the stub prints besides the report, as Betterleaks prints the rule
// or the matched line. It must never reach the output.
const SECRET = "LEAKED-TEXT";

// The commit of a finding in a diff, as the stub reports it.
const FINDING_COMMIT = "c0ffee";

const STUB = `#!/bin/sh
# Stands in for betterleaks: appends its arguments and, for the stdin scan,
# its input to $STUB_LOG. Fails the scan named in $STUB_FAILS (git, stdin or
# both): the host scan with exit 1; the GUID and term scan, the one with a
# report, with exit 3 and a finding at line $STUB_LINE of commit
# $STUB_COMMIT, written by the report template, its fields filled in by sed
# for a single finding. With $STUB_BROKEN set, that scan fails as on an
# invalid regex: exit 1, quoting the text of the rule. It also records the
# term rule of its config.
echo "args: $*" >> "$STUB_LOG"
scan=git
report=
template=
config=
prev=
for arg in "$@"; do
  [ "$arg" = stdin ] && scan=stdin && cat >> "$STUB_LOG"
  [ "$prev" = --report-path ] && report=$arg
  [ "$prev" = --report-template ] && template=$arg
  [ "$prev" = --config ] && config=$arg
  prev=$arg
done
if [ -n "$report" ]; then
  if [ -n "$STUB_BROKEN" ]; then
    echo "invalid regex ${SECRET}"
    echo "invalid regex ${SECRET}" >&2
    exit 1
  fi
  sed -n '/^id = "private-term"$/,/^regex/s/^regex/term rule: regex/p' "$config" >> "$STUB_LOG"
  case "$STUB_FAILS" in
    "$scan" | both)
      echo "${SECRET}"
      echo "${SECRET}" >&2
      sed -e 's/{{ range \\. }}//' -e 's/{{ end }}//' \\
        -e 's/{{ \\.RuleID }}/private-term/' -e 's/{{ \\.File }}/f.txt/' \\
        -e "s/{{ \\.StartLine }}/$STUB_LINE/" -e "s/{{ \\.Commit }}/$STUB_COMMIT/" \\
        "$template" > "$report"
      exit 3 ;;
  esac
  : > "$report"
  exit 0
fi
case "$STUB_FAILS" in
  "$scan" | both) exit 1 ;;
esac
exit 0
`;

type Scan = "git" | "stdin" | "both" | "none";

// Built once: the wrappers and the stub do not depend on the test.
let sandbox: string;
let toolsDir: string;
// For bash, the tools without it.
const toolsWithout: Partial<Record<Required, string>> = {};
let stubDir: string;
// Built for each test: the repositories and the stub's record.
let tmp: string;
let work: string;
let remote: string;
let log: string;

/**
 * Runs git with an environment of its own, in the work tree unless `cwd` says
 * otherwise. Nothing is inherited: run from a git hook, this test sees
 * GIT_DIR pointing at the real repository, and git would act on that.
 */
function git(
  args: string[],
  {
    missing,
    failingScan = "none",
    findingLine = 1,
    broken = false,
    cwd = work,
  }: {
    missing?: Required;
    failingScan?: Scan;
    findingLine?: number;
    broken?: boolean;
    cwd?: string;
  } = {},
): { status: number; stdout: string; stderr: string } {
  const path =
    missing === "betterleaks"
      ? [toolsDir]
      : [stubDir, (missing && toolsWithout[missing]) || toolsDir];
  const result = spawnSync(join(toolsDir, "git"), args, {
    cwd,
    env: {
      PATH: path.join(delimiter),
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      STUB_LOG: log,
      STUB_FAILS: failingScan,
      STUB_LINE: String(findingLine),
      STUB_COMMIT: FINDING_COMMIT,
      STUB_BROKEN: broken ? "1" : "",
    },
    encoding: "utf8",
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** git for the steps a test only prepares with: a failure stops the test. */
function mustGit(args: string[], cwd = work): string {
  const { status, stdout, stderr } = git(args, { cwd });
  if (status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${status}): ${stderr}`);
  }
  return stdout;
}

/** An empty commit; returns its sha. */
function commit(message: string): string {
  mustGit(["commit", "--allow-empty", "-m", message]);
  return mustGit(["rev-parse", "HEAD"]).trim();
}

/**
 * A first commit on main, pushed, and the stub's record of that push thrown
 * away; returns the commit's sha.
 */
function pushedMain(): string {
  const first = commit("first");
  mustGit(["push", "origin", "main"]);
  rmSync(log);
  return first;
}

/** The branches of the bare repository. */
function remoteBranches(): string[] {
  return mustGit(
    ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    remote,
  )
    .split("\n")
    .filter(Boolean);
}

/** What the stub recorded, or "" when it never ran. */
function stubLog(): string {
  try {
    return readFileSync(log, "utf8");
  } catch {
    return "";
  }
}

/**
 * The stub's argument lines for the commit diff scans: the host and ID
 * scan's, with the rules file as it is, or the GUID and term scan's, with a
 * copy.
 */
function diffScans(scan: "hosts" | "terms" = "hosts"): string[] {
  return stubLog()
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("args: ") &&
        line.includes(" git . ") &&
        line.includes("--config .betterleaks.toml ") === (scan === "hosts"),
    );
}

/** Writes the term list the hook reads, in the git directory. */
function writeTerms(content: string): void {
  writeFileSync(join(work, ".git/private-terms"), content);
}

/** Sets the scan script's boundary to a commit of the test repository. */
function setBoundary(sha: string): void {
  const script = join(work, "scripts/scan-commits.sh");
  const text = readFileSync(script, "utf8");
  const replaced = text.replace(/^BOUNDARY=[0-9a-f]{40}$/m, `BOUNDARY=${sha}`);
  if (replaced === text) throw new Error("no BOUNDARY line in the script");
  writeFileSync(script, replaced);
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "dataverse-mcp-pre-push-tools-"));
  toolsDir = join(sandbox, "tools");
  stubDir = join(sandbox, "bin");
  for (const dir of [toolsDir, stubDir]) mkdirSync(dir);
  for (const without of ["bash"] as const) {
    const dir = join(sandbox, `tools-without-${without}`);
    mkdirSync(dir);
    toolsWithout[without] = dir;
  }
  for (const tool of TOOLS) {
    const wrapper = `#!/bin/sh\nexec "${locate(tool)}" "$@"\n`;
    writeFileSync(join(toolsDir, tool), wrapper, { mode: 0o755 });
    for (const [without, dir] of Object.entries(toolsWithout)) {
      if (tool !== without) {
        writeFileSync(join(dir, tool), wrapper, { mode: 0o755 });
      }
    }
  }
  writeFileSync(join(stubDir, "betterleaks"), STUB, { mode: 0o755 });
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "dataverse-mcp-pre-push-"));
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  log = join(tmp, "stub.log");

  mustGit(["init", "--quiet", "--bare", remote], tmp);
  mustGit(["init", "--quiet", "--initial-branch=main", work], tmp);
  // The hook and the script it calls, as the repository has them. git runs
  // the hook the way husky's wrapper does, with sh -e: a command in the hook
  // that fails unguarded stops it, here as there.
  mkdirSync(join(work, ".husky"));
  cpSync(join(REPO, ".husky/pre-push"), join(work, ".husky/pre-push"));
  mkdirSync(join(work, "hooks"));
  writeFileSync(
    join(work, "hooks/pre-push"),
    '#!/bin/sh\nexec sh -e .husky/pre-push "$@"\n',
    { mode: 0o755 },
  );
  mkdirSync(join(work, "scripts"));
  cpSync(
    join(REPO, "scripts/scan-commits.sh"),
    join(work, "scripts/scan-commits.sh"),
  );
  cpSync(join(REPO, ".betterleaks.toml"), join(work, ".betterleaks.toml"));
  for (const setting of [
    ["user.name", "Test"],
    ["user.email", "test@example.com"],
    ["core.hooksPath", "hooks"],
  ]) {
    mustGit(["config", ...setting]);
  }
  mustGit(["remote", "add", "origin", remote]);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// The hook is a POSIX shell script; git for Windows brings its own sh, which
// these tests do not look for. Each test pushes for real, several times:
// the timeout leaves room for a loaded machine.
describe.skipIf(process.platform === "win32")(
  "pre-push hook",
  {
    timeout: 30_000,
  },
  () => {
    // Each scan on its own: a finding in a diff, or in a message, is enough.
    for (const failingScan of ["git", "stdin"] as const) {
      it(`refuses the push when the ${failingScan} scan fails`, () => {
        commit("first");

        const push = git(["push", "origin", "main"], { failingScan });

        expect(push.status).not.toBe(0);
        expect(push.stderr).toContain("pre-push: the push is refused");
        expect(remoteBranches()).toEqual([]);
        // The other scan still ran.
        expect(stubLog()).toMatch(/args: .* git \./);
        expect(stubLog()).toMatch(/args: .* stdin/);
      });
    }

    it("lets the push through when the scans pass", () => {
      commit("first");

      expect(git(["push", "origin", "main"]).status).toBe(0);
      expect(remoteBranches()).toEqual(["main"]);
      // Both scans ran, with the project rules.
      expect(stubLog()).toMatch(/args: --config \.betterleaks\.toml .* git \./);
      expect(stubLog()).toMatch(/args: --config \.betterleaks\.toml .* stdin/);
    });

    it("scans every commit of a new branch the remote does not have", () => {
      const first = pushedMain();
      mustGit(["switch", "--quiet", "-c", "feature"]);
      const second = commit("second");
      const third = commit("third");

      expect(git(["push", "origin", "feature"]).status).toBe(0);

      // The messages, by the commits git log printed for the stdin scan.
      expect(stubLog()).toContain(`commit ${second}`);
      expect(stubLog()).toContain(`commit ${third}`);
      expect(stubLog()).not.toContain(`commit ${first}`);
      // The diffs, by the revisions handed to the git scan.
      expect(diffScans()).toEqual([
        expect.stringContaining(
          `--log-opts=--diff-merges=first-parent ${third} --not --remotes=origin`,
        ),
      ]);
    });

    it("scans only the new commits of a branch the remote has", () => {
      const first = pushedMain();
      const second = commit("second");

      expect(git(["push", "origin", "main"]).status).toBe(0);

      expect(stubLog()).toContain(`commit ${second}`);
      expect(stubLog()).not.toContain(`commit ${first}`);
      expect(diffScans()).toEqual([
        expect.stringContaining(
          `--log-opts=--diff-merges=first-parent ${second} --not --remotes=origin`,
        ),
      ]);
    });

    it("scans every branch of one push, in one scan", () => {
      pushedMain();
      mustGit(["switch", "--quiet", "-c", "one"]);
      const one = commit("one");
      mustGit(["switch", "--quiet", "-c", "two", "main"]);
      const two = commit("two");

      expect(git(["push", "origin", "one", "two"]).status).toBe(0);

      expect(stubLog()).toContain(`commit ${one}`);
      expect(stubLog()).toContain(`commit ${two}`);
      expect(diffScans()).toEqual([
        expect.stringContaining(
          `--log-opts=--diff-merges=first-parent ${one} ${two} --not --remotes=origin`,
        ),
      ]);
    });

    it("reads the sha of a ref typed with spaces in it", () => {
      pushedMain();
      const second = commit("second");

      expect(
        git(["push", "origin", "HEAD@{0 minutes ago}:refs/heads/typed"]).status,
      ).toBe(0);

      expect(stubLog()).toContain(`commit ${second}`);
      expect(diffScans()).toEqual([
        expect.stringContaining(` ${second} --not --remotes=origin`),
      ]);
    });

    it("does not scan a branch deletion", () => {
      pushedMain();
      mustGit(["push", "origin", "main:gone"]);
      rmSync(log);

      expect(
        git(["push", "origin", "--delete", "gone"], { failingScan: "both" })
          .status,
      ).toBe(0);
      expect(stubLog()).toBe("");
      expect(remoteBranches()).toEqual(["main"]);
    });

    it("scans the whole history for a push to a path, also one with a space", () => {
      const first = pushedMain();
      const second = commit("second");
      const elsewhere = join(tmp, "another remote.git");
      mustGit(["init", "--quiet", "--bare", elsewhere], tmp);

      expect(git(["push", elsewhere, "main"]).status).toBe(0);

      expect(stubLog()).toContain(`commit ${first}`);
      expect(stubLog()).toContain(`commit ${second}`);
      expect(diffScans()).toEqual([
        expect.stringMatching(
          new RegExp(`--log-opts=--diff-merges=first-parent ${second}$`),
        ),
      ]);
    });

    it("builds the term rule from the list in the git directory", () => {
      writeTerms("# a comment\n\n  # another\nzorblax\r\nqux[0-9]+  \n");
      commit("first");

      const push = git(["push", "origin", "main"]);

      expect(push.status).toBe(0);
      expect(push.stderr).not.toContain("private-terms does not exist");
      expect(push.stderr).not.toContain("the term rule is left out");
      expect(stubLog()).toContain(
        "term rule: regex = '''(?i)(?:(?:zorblax)|(?:qux[0-9]+))'''",
      );
      expect(diffScans("terms")).toEqual([
        expect.stringContaining(
          "--enable-rule guid --enable-rule private-term",
        ),
      ]);
      // The boundary commit is not in this repository.
      expect(push.stderr).toContain("is not in this clone");
    });

    it("leaves the term rule out with a hint when there is no list", () => {
      commit("first");

      const push = git(["push", "origin", "main"]);

      expect(push.status).toBe(0);
      expect(push.stderr).toMatch(/pre-push: .*private-terms does not exist/);
      expect(push.stderr).toContain("the term rule is left out");
      expect(stubLog()).not.toContain("term rule:");
      expect(diffScans("terms")).toEqual([
        expect.stringContaining("--enable-rule guid --redact"),
      ]);
    });

    it("leaves the term rule out when the list holds only comments and blank lines", () => {
      writeTerms("# a comment\n\n   \n");
      commit("first");

      const push = git(["push", "origin", "main"]);

      expect(push.status).toBe(0);
      expect(push.stderr).not.toContain("private-terms does not exist");
      expect(push.stderr).toContain("the term rule is left out");
      expect(stubLog()).not.toContain("term rule:");
    });

    it("prints the file, line and commit of a finding in a diff, not its text", () => {
      writeTerms("zorblax\n");
      commit("first");

      const push = git(["push", "origin", "main"], { failingScan: "git" });

      expect(push.status).not.toBe(0);
      expect(push.stderr).toContain(
        `scan-commits: private-term in f.txt:1, commit ${FINDING_COMMIT}`,
      );
      expect(push.stdout + push.stderr).not.toContain(SECRET);
      expect(remoteBranches()).toEqual([]);
    });

    it("prints the commit and line of a finding in a message, not its text", () => {
      writeTerms("zorblax\n");
      // In the stream the scan reads: commit <sha>, subject, blank, body.
      const sha = commit("subject\n\nbody");

      const push = git(["push", "origin", "main"], {
        failingScan: "stdin",
        findingLine: 4,
      });

      expect(push.status).not.toBe(0);
      expect(push.stderr).toContain(
        `scan-commits: private-term in the message of commit ${sha}, line 3`,
      );
      expect(push.stdout + push.stderr).not.toContain(SECRET);
    });

    it("prints only its own line when the GUID and term scan cannot run", () => {
      writeTerms("zorblax(\n");
      commit("first");

      const push = git(["push", "origin", "main"], { broken: true });

      expect(push.status).not.toBe(0);
      expect(push.stderr).toContain(
        "scan-commits: the GUID and term scan could not run (exit 1)",
      );
      expect(push.stdout + push.stderr).not.toContain(SECRET);
      expect(remoteBranches()).toEqual([]);
    });

    it("scans GUIDs and terms only after the boundary, hosts in every commit", () => {
      const first = commit("first");
      const second = commit("second");
      setBoundary(first);
      const elsewhere = join(tmp, "elsewhere.git");
      mustGit(["init", "--quiet", "--bare", elsewhere], tmp);

      const push = git(["push", elsewhere, "main"]);

      expect(push.status).toBe(0);
      expect(push.stderr).not.toContain("is not in this clone");
      expect(diffScans("hosts")).toEqual([
        expect.stringMatching(
          new RegExp(`--log-opts=--diff-merges=first-parent ${second}$`),
        ),
      ]);
      expect(diffScans("terms")).toEqual([
        expect.stringMatching(
          new RegExp(
            `--log-opts=--diff-merges=first-parent \\^${first} ${second}$`,
          ),
        ),
      ]);
    });

    it("keeps the boundary out of the commits a push to a named remote excludes", () => {
      const first = pushedMain();
      setBoundary(first);
      const second = commit("second");

      expect(git(["push", "origin", "main"]).status).toBe(0);

      expect(diffScans("terms")).toEqual([
        expect.stringContaining(
          `--log-opts=--diff-merges=first-parent ^${first} ${second} --not --remotes=origin`,
        ),
      ]);
    });

    it("reads the list of the main checkout from a worktree", () => {
      // The worktree checks out the hook and the script: they are committed.
      mustGit(["add", ".husky", "hooks", "scripts", ".betterleaks.toml"]);
      commit("tools");
      const worktree = join(tmp, "worktree");
      mustGit(["worktree", "add", "--quiet", "-b", "side", worktree]);
      writeTerms("zorblax\n");
      mustGit(["commit", "--allow-empty", "-m", "side"], worktree);

      const push = git(["push", "origin", "side"], { cwd: worktree });

      expect(push.status).toBe(0);
      expect(stubLog()).toContain(
        "term rule: regex = '''(?i)(?:(?:zorblax))'''",
      );
    });

    for (const missing of REQUIRED) {
      it(`lets the push through with a warning when ${missing} is missing`, () => {
        commit("first");

        const push = git(["push", "origin", "main"], { missing });

        expect(push.status).toBe(0);
        expect(push.stderr).toContain(`pre-push: ${missing} is not on PATH`);
        expect(remoteBranches()).toEqual(["main"]);
      });
    }

    it("does not warn about a missing betterleaks when the push adds no commits", () => {
      pushedMain();
      mustGit(["push", "origin", "main:gone"]);

      const push = git(["push", "origin", "--delete", "gone"], {
        missing: "betterleaks",
      });

      expect(push.status).toBe(0);
      expect(push.stderr).not.toContain("pre-push:");
    });
  },
);
