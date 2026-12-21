// What a hostile caller, repository or server must not get.
//
// Each scenario that relies on git behaving in some way starts with a control
// that shows plain git doing the bad thing, so a pass cannot come from a git that
// would not have done it anyway. fancy-git-php holds the same cases.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitError } from "../src/errors.js";
import { GitRepository } from "../src/repository.js";
import { StubProcessRunner } from "../src/testing.js";
import type { OperationProposal } from "../src/types.js";

vi.setConfig({ testTimeout: 60_000 });

const DATE = "2026-01-02T03:04:05+02:00";

let root = "";
let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync.native(tmpdir()), "fancy-git-hostile-"));
  savedEnv = { ...process.env };
  for (const name of Object.keys(process.env)) if (name.toUpperCase().startsWith("GIT_")) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = join(root, "no-such-gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Deliberately not the code under test: this is the test's own route to git. */
function git(cwd: string, args: string[], mayFail = false): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE },
    });
  } catch (error) {
    if (mayFail) return String((error as { stdout?: string }).stdout ?? "");
    throw error;
  }
}

function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

function commit(dir: string, message: string): void {
  git(dir, ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "--allow-empty", "-m", message]);
}

/** Everything a logger could take from a rejection. */
async function failure(call: () => Promise<unknown>): Promise<string> {
  try {
    const result = await call();
    return `RETURNED ${JSON.stringify(result)}`;
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    return `${String(error)}\n${(error as Error).stack ?? ""}`;
  }
}

describe("proposals", () => {
  it("never echo a credential in a remote", async () => {
    const secret = "hunter2-not-a-shape";
    const runner = new StubProcessRunner();
    const repository = new GitRepository(".", runner);
    const propose = { pendingMode: "propose" } as const;
    const remotes: Record<string, string> = {
      [`https://user:${secret}@example.com/a/b.git`]: "https://example.com/a/b.git",
      [`HTTPS://${secret}@example.com/a/b.git`]: "HTTPS://example.com/a/b.git",
      [`https://user:${secret}@proxy@example.com/a`]: "https://example.com/a",
      [`ssh://git:${secret}@example.com/a/b`]: "ssh://git@example.com/a/b",
      [`https://example.com/a?access_token=${secret}`]: "https://example.com/a?access_token=[REDACTED]",
    };
    for (const [remote, shown] of Object.entries(remotes)) {
      for (const proposal of [
        await repository.fetch(remote, propose),
        await repository.pull(remote, "main", propose),
        await repository.push(remote, "main", propose),
      ]) {
        expect(JSON.stringify(proposal)).not.toContain(secret);
        expect((proposal as OperationProposal).arguments.remote).toBe(shown);
      }
    }
    for (const remote of ["origin", "https://example.com:8080/a/b.git", "ssh://git@example.com:22/a/b", "git@example.com:a/b.git", "../peer"]) {
      expect(await repository.fetch(remote, propose)).toEqual({ operation: "fetch", arguments: { remote }, summary: `Fetch ${remote}` });
    }
    expect(runner.calls).toHaveLength(0);
  });
});

describe("diff() stays in the repository", () => {
  // Given two paths and at least one outside the repository, git diff switches
  // to --no-index by itself and compares any two files on the machine.
  it.each([
    ["a repository", true],
    ["not a repository", false],
  ])("cannot read files outside the repository from %s", async (_, inside) => {
    let where = join(root, "plain");
    if (inside) {
      where = repo("app");
      commit(where, "first");
    } else {
      mkdirSync(where);
    }
    for (const name of ["one", "two"]) writeFileSync(join(root, name), `SECRET ${name}\n`);
    const absolute = [join(root, "one"), join(root, "two")] as const;
    expect(git(where, ["diff", ...absolute], true)).toContain("SECRET"); // the control
    expect(git(where, ["diff", "--", ...absolute], true)).toContain("SECRET");

    const repository = new GitRepository(where);
    const pairs: Array<readonly [string, string]> = [absolute, ["../one", "../two"], ["../one", "../one"], ["/dev/null", absolute[0]]];
    for (const [first, second] of pairs) {
      const calls = [
        () => repository.diff({ from: first, to: second }),
        () => repository.diff({ paths: [first, second] }),
        () => repository.diff({ from: first, paths: [second] }),
        () => repository.diff({ from: first, to: second, paths: ["."] }),
        () => repository.diff({ paths: [first, second], staged: true }),
        () => repository.diff({ from: "HEAD", paths: [first, second] }),
      ];
      for (const [index, call] of calls.entries()) {
        const seen = await failure(call);
        expect(seen, `call ${index} with ${first} and ${second}`).not.toMatch(/SECRET|RETURNED/);
      }
    }
  });

  it("still takes paths and refs inside the repository", async () => {
    const dir = repo("app");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "a.txt"), "one\n");
    git(dir, ["add", "."]);
    commit(dir, "first");
    writeFileSync(join(dir, "sub", "a.txt"), "two\n");
    const repository = new GitRepository(dir);

    expect((await repository.diff({ paths: ["sub/a.txt"] })).files).toEqual(["sub/a.txt"]);
    expect((await repository.diff({ paths: ["sub/../sub/a.txt"] })).files).toEqual(["sub/a.txt"]);
    expect((await repository.diff({ paths: [join(dir, "sub", "a.txt")] })).files).toEqual(["sub/a.txt"]);
    expect((await repository.diff({ from: "HEAD", paths: ["."] })).files).toEqual(["sub/a.txt"]);
  });

  it("puts every path after a double dash", async () => {
    const runner = new StubProcessRunner([""]);
    await new GitRepository(".", runner).diff({ from: "HEAD", paths: ["--output=pwned"] });
    const args = runner.calls[0]!.args;
    expect(args.indexOf("--")).toBeLessThan(args.indexOf("--output=pwned"));
  });
});
