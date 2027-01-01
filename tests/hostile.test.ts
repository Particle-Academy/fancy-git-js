// What a hostile caller, repository or server must not get.
//
// Each scenario that relies on git behaving in some way starts with a control
// that shows plain git doing the bad thing, so a pass cannot come from a git that
// would not have done it anyway. fancy-git-php holds the same cases.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitError } from "../src/errors.js";
import { NodeProcessRunner } from "../src/process.js";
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

/** A shell command for a config value or a hook that leaves `marker` behind when it runs. */
const plant = (marker: string) => `echo ran > '${marker.replaceAll("\\", "/")}'`;

function plantHook(dir: string, name: string, marker: string): void {
  mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
  writeFileSync(join(dir, ".git", "hooks", name), `#!/bin/sh\n${plant(marker)}\n`);
  chmodSync(join(dir, ".git", "hooks", name), 0o755);
}

async function settle(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (error) {
    // Failing is fine. Running the program is not.
    expect(error).toBeInstanceOf(GitError);
  }
}

describe("programs the repository's own config names", () => {
  it("are not run by reads", async () => {
    const dir = repo("app");
    writeFileSync(join(dir, "a.txt"), "1\n");
    writeFileSync(join(dir, ".gitattributes"), "*.txt diff=evil\n");
    git(dir, ["add", "."]);
    commit(dir, "first");
    writeFileSync(join(dir, "a.txt"), "2\n");
    const marker = join(root, "ran");
    const repository = new GitRepository(dir);

    const cases: Array<[string, string[], () => Promise<unknown>]> = [
      ["core.fsmonitor", ["status"], () => repository.status()],
      ["diff.evil.textconv", ["diff"], () => repository.diff()],
      ["diff.evil.command", ["diff"], () => repository.diff()],
      ["diff.external", ["diff"], () => repository.diff()],
    ];
    for (const [key, control, read] of cases) {
      git(dir, ["config", key, plant(marker) + (key === "core.fsmonitor" ? "; false" : "; cat <")]);
      git(dir, control, true);
      if (key === "core.fsmonitor" && !existsSync(marker)) {
        // Whether plain git status runs the fsmonitor hook here depends on the
        // git build and the index's state: it fires on a developer machine and
        // under WSL, but not on GitHub's Ubuntu or Windows runners. Without a
        // control there is nothing to measure, so this key is skipped there; the
        // setting itself is asserted in the gitEnvironment test.
        git(dir, ["config", "--unset", key]);
        continue;
      }
      expect(existsSync(marker), `the control for ${key} did not fire`).toBe(true);
      unlinkSync(marker);
      await settle(read);
      expect(existsSync(marker), key).toBe(false);
      git(dir, ["config", "--unset", key]);
    }
  });

  // Whether the fsmonitor control fires depends on the runner's git, so this
  // proves the other half on every platform: a git started by the real runner
  // reads the disabling values, not the ones the repository set.
  it("are overridden in the git the runner starts", async () => {
    const dir = repo("app");
    const hooks = `${dir.replaceAll("\\", "/")}/.git/hooks`;
    git(dir, ["config", "core.fsmonitor", plant(join(root, "ran"))]);
    git(dir, ["config", "core.hooksPath", hooks]);
    git(dir, ["config", "log.showSignature", "true"]);
    git(dir, ["config", "protocol.fd.allow", "always"]);
    const read = async (key: string, runner = new NodeProcessRunner()) =>
      (await runner.run("git", ["-C", dir, "config", "--get", key])).stdout.trim();

    expect(await read("core.fsmonitor")).toBe("false");
    expect(await read("core.hooksPath")).toBe("/dev/null");
    expect(await read("log.showSignature")).toBe("false");
    expect(await read("protocol.fd.allow")).toBe("never");
    expect(await read("core.hooksPath", new NodeProcessRunner({ allowHooks: true }))).toBe(hooks);
  });

  it("include no signature program run by log", async () => {
    const dir = repo("app");
    const marker = join(root, "ran");
    const program = join(root, "gpg.sh");
    writeFileSync(program, `#!/bin/sh\n${plant(marker)}\n`);
    chmodSync(program, 0o755);
    const tree = git(dir, ["write-tree"]).trim();
    const raw = join(root, "commit");
    writeFileSync(
      raw,
      `tree ${tree}\nauthor A <a@example.com> 1 +0000\ncommitter A <a@example.com> 1 +0000\n` +
        "gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n",
    );
    const id = git(dir, ["hash-object", "-t", "commit", "-w", raw]).trim();
    git(dir, ["update-ref", "refs/heads/main", id]);
    git(dir, ["config", "log.showSignature", "true"]);
    git(dir, ["config", "gpg.program", program.replaceAll("\\", "/")]);
    git(dir, ["log"], true);
    expect(existsSync(marker), "the control did not fire").toBe(true);
    unlinkSync(marker);

    expect((await new GitRepository(dir).log())[0]!.subject).toBe("signed");
    expect(existsSync(marker)).toBe(false);
  });

  it("include no hook", async () => {
    const origin = repo("origin");
    commit(origin, "first");
    const dir = join(root, "clone");
    git(root, ["clone", "-q", origin, dir]);
    git(dir, ["config", "user.name", "Ada"]);
    git(dir, ["config", "user.email", "ada@example.com"]);
    const names = ["post-checkout", "pre-commit", "commit-msg", "post-commit", "pre-push"];
    for (const name of names) plantHook(dir, name, join(root, name));
    const fired = () => names.filter((name) => existsSync(join(root, name)));
    const clear = () => names.forEach((name) => existsSync(join(root, name)) && unlinkSync(join(root, name)));

    const use = async (repository: GitRepository, branch: string) => {
      git(dir, ["branch", branch]);
      await repository.checkout(branch);
      writeFileSync(join(dir, `${branch}.txt`), "x\n");
      await repository.stage([`${branch}.txt`]);
      await repository.commit(branch);
      await repository.push("origin", branch);
      const seen = fired();
      clear();
      return seen;
    };

    expect(await use(new GitRepository(dir, new NodeProcessRunner({ allowHooks: true })), "one")).toEqual(names); // the control
    expect(await use(new GitRepository(dir), "two")).toEqual([]);
    // Not even when the repository points core.hooksPath at them itself.
    git(dir, ["config", "core.hooksPath", join(dir, ".git", "hooks").replaceAll("\\", "/")]);
    expect(await use(new GitRepository(dir), "three")).toEqual([]);
  });

  it("include no hook set in config", async (context) => {
    const dir = repo("app");
    commit(dir, "first");
    const marker = join(root, "ran");
    git(dir, ["config", "hook.mine.event", "post-checkout"]);
    git(dir, ["config", "hook.mine.command", plant(marker)]);
    for (const branch of ["one", "two", "three", "four"]) git(dir, ["branch", branch]);
    git(dir, ["checkout", "-q", "one"]);
    if (!existsSync(marker)) return context.skip("this git does not take hooks from config");
    unlinkSync(marker);
    git(dir, ["-c", "hook.post-checkout.enabled=false", "checkout", "-q", "two"]);
    if (existsSync(marker)) return context.skip("this git has no switch for a hook event");

    await new GitRepository(dir).checkout("three");
    expect(existsSync(marker)).toBe(false);

    await new GitRepository(dir, new NodeProcessRunner({ allowHooks: true })).checkout("four");
    expect(existsSync(marker)).toBe(true);
  });

  it("include none a submodule's config names, in diff", async () => {
    const library = repo("library");
    writeFileSync(join(library, "a.txt"), "1\n");
    git(library, ["add", "."]);
    commit(library, "first");
    const dir = repo("app");
    git(dir, ["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "library"]);
    commit(dir, "first");
    const submodule = join(dir, "library");
    writeFileSync(join(submodule, "a.txt"), "2\n");
    git(submodule, ["add", "."]);
    commit(submodule, "second");
    const marker = join(root, "ran");
    git(submodule, ["config", "diff.external", `${plant(marker)}; true`]);
    git(dir, ["config", "diff.submodule", "diff"]);
    git(dir, ["diff", "--no-ext-diff", "--no-textconv"], true);
    expect(existsSync(marker), "the control did not fire").toBe(true);
    unlinkSync(marker);

    expect((await new GitRepository(dir).diff()).files).toEqual(["library"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("include no fd:: transport on a configured remote", async () => {
    const dir = repo("app");
    git(dir, ["config", "remote.evil.url", "fd::17"]);
    // The timeout is for a git that does not refuse it, which may never answer.
    await expect(new GitRepository(dir).fetch("evil", { timeoutMs: 20_000 })).rejects.toThrow("'fd' not allowed");
  });

  it("are switched off by settings added after the host's own", () => {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "user.name";
    process.env.GIT_CONFIG_VALUE_0 = "Host";
    const env = new NodeProcessRunner()["gitEnvironment"]();
    const pairs: Record<string, string> = {};
    for (let i = 1; i < Number(env.GIT_CONFIG_COUNT); i += 1) pairs[env[`GIT_CONFIG_KEY_${i}`]!] = env[`GIT_CONFIG_VALUE_${i}`]!;

    expect(env.GIT_CONFIG_COUNT).toBe("28");
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(pairs).toEqual({
      "core.fsmonitor": "false",
      "log.showSignature": "false",
      "protocol.ext.allow": "never",
      "protocol.fd.allow": "never",
      "core.hooksPath": "/dev/null",
      "hook.applypatch-msg.enabled": "false",
      "hook.pre-applypatch.enabled": "false",
      "hook.post-applypatch.enabled": "false",
      "hook.pre-commit.enabled": "false",
      "hook.pre-merge-commit.enabled": "false",
      "hook.prepare-commit-msg.enabled": "false",
      "hook.commit-msg.enabled": "false",
      "hook.post-commit.enabled": "false",
      "hook.pre-rebase.enabled": "false",
      "hook.post-checkout.enabled": "false",
      "hook.post-merge.enabled": "false",
      "hook.pre-push.enabled": "false",
      "hook.pre-receive.enabled": "false",
      "hook.update.enabled": "false",
      "hook.proc-receive.enabled": "false",
      "hook.post-receive.enabled": "false",
      "hook.post-update.enabled": "false",
      "hook.reference-transaction.enabled": "false",
      "hook.push-to-checkout.enabled": "false",
      "hook.pre-auto-gc.enabled": "false",
      "hook.post-rewrite.enabled": "false",
      "hook.post-index-change.enabled": "false",
    });
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    const allowed = new NodeProcessRunner({ allowHooks: true })["gitEnvironment"]();
    expect(allowed.GIT_CONFIG_COUNT).toBe("5");
    expect(Object.values(allowed)).not.toContain("core.hooksPath");
  });

  it("include no textconv in diff's arguments", async () => {
    const runner = new StubProcessRunner([""]);
    await new GitRepository(".", runner).diff();
    expect(runner.calls[0]!.args).toEqual(expect.arrayContaining(["--no-textconv", "--no-ext-diff"]));
  });
});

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
  // The first two assertions are the control: they show plain git here does leave
  // the repository, so a pass cannot come from a git that would not have.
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
