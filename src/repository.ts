import { resolve } from "node:path";
import type {
  Branch,
  CommandOptions,
  Commit,
  Diff,
  DiffQuery,
  FileChange,
  LogQuery,
  MutationOptions,
  OperationProposal,
  RepositoryInfo,
  WorkingTreeStatus,
} from "./types.js";
import { NodeProcessRunner, type ProcessRunner } from "./process.js";
import { GitError, redactSecrets } from "./errors.js";

const FIELD = "\x1f";
const RECORD = "\x1e";

/**
 * log() prints text a repository's authors chose, and an author name or a subject
 * can hold FIELD or RECORD, so a commit could forge fields. git never prints NUL
 * from a commit's text. It spells it %x00 in the format, since an argument cannot
 * carry one. Ref names cannot hold control characters, so branches() keeps FIELD.
 */
const LOG_FIELD = "\0";

/**
 * git ends every line of a --format with its own newline, so a record really ends
 * in RECORD plus a newline. The pair is unambiguous, because the only free text
 * before it is single-line. Nothing else is trimmed, so a record's own text
 * survives. A runner may hand back CRLF, or a final record without its newline.
 */
function records(output: string): string[] {
  const normalized = output.replaceAll(`${RECORD}\r\n`, `${RECORD}\n`);
  const terminated = normalized.endsWith(RECORD) ? `${normalized}\n` : normalized;
  return terminated.split(`${RECORD}\n`).filter((record) => record !== "");
}

/** Exactly `count` fields, the last keeping any separator of its own. */
function fields(record: string, separator: string, count: number): string[] {
  const parts = record.split(separator);
  if (parts.length < count) {
    throw new GitError("unknown", `Unexpected git output: expected ${count} fields in a record, found ${parts.length}.`);
  }
  return [...parts.slice(0, count - 1), parts.slice(count - 1).join(separator)];
}

const changeKind: Record<string, FileChange["index"]> = {
  ".": null,
  "A": "added",
  "M": "modified",
  "D": "deleted",
  "R": "renamed",
  "C": "copied",
  "U": "conflicted",
  "?": "untracked",
};

function parseChange(code: string): FileChange["index"] {
  return Object.prototype.hasOwnProperty.call(changeKind, code)
    ? changeKind[code]!
    : "conflicted";
}

// These packages are agent-driven: refs and remotes can be supplied by an
// untrusted caller, so a value git would parse as an option or a
// command-executing transport helper must never reach it as a positional arg.

/**
 * Reject a value git would treat as a command-line option. Without this, a ref
 * like `--output=/path` becomes `git log --output=<file>` (arbitrary file
 * write) and a remote like `--upload-pack=<cmd>` injects a git flag.
 */
function assertNotOption(value: string, label: string): void {
  if (value.startsWith("-")) {
    throw new GitError("invalid_argument", `Refusing ${label} that resembles a command-line option: ${value}`);
  }
}

/**
 * Reject a remote using a git remote-helper transport that can execute a local
 * command (`ext::sh -c …`, `fd::…`) — the classic git-wrapper RCE — on top of
 * the option check.
 */
function assertSafeRemote(remote: string, label = "remote"): void {
  assertNotOption(remote, label);
  if (/^(ext|fd)::/i.test(remote)) {
    throw new GitError("invalid_argument", `Refusing ${label} using a disallowed transport helper: ${remote}`);
  }
}

/**
 * A remote as a proposal may show it. A proposal is made to be shown, logged and
 * passed between agents, so it never carries a credential: userinfo is dropped
 * from an http(s) URL (a lone user there is often a token), a password is dropped
 * from any other scheme's URL (`ssh://git@host` keeps its user), and
 * redactSecrets() removes the shapes it knows, such as `access_token=`. String
 * operations only, so no input can make this slow.
 */
function scrubRemote(remote: string): string {
  const scheme = remote.indexOf("://");
  if (scheme > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(remote.slice(0, scheme))) {
    const start = scheme + 3;
    let end = start;
    while (end < remote.length && !"/?#".includes(remote[end]!)) end += 1;
    const authority = remote.slice(start, end);
    const at = authority.lastIndexOf("@");
    if (at !== -1) {
      const userinfo = authority.slice(0, at);
      const http = ["http", "https"].includes(remote.slice(0, scheme).toLowerCase());
      const colon = userinfo.indexOf(":");
      const kept = http ? "" : colon === -1 ? `${userinfo}@` : `${userinfo.slice(0, colon)}@`;
      remote = remote.slice(0, start) + kept + authority.slice(at + 1) + remote.slice(end);
    }
  }
  return redactSecrets(remote);
}

/** A path's segments with `.` and `..` resolved, or null if `..` climbs above the root. */
function segments(path: string): string[] | null {
  const out: string[] = [];
  for (const segment of path.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out;
}

export class GitRepository {
  readonly directory: string;

  constructor(directory: string, private readonly runner: ProcessRunner = new NodeProcessRunner()) {
    this.directory = resolve(directory);
  }

  /**
   * A diff argument naming a file outside the repository directory is refused
   * before git sees it. Lexical only: absolute paths, and `..` segments that climb
   * out of the directory. A ref never has either (`main..feature` is one segment),
   * so refs pass. git refuses the rest itself, now that diff cannot leave the
   * repository.
   */
  private assertInsideDirectory(value: string, label: string): void {
    const windows = process.platform === "win32";
    const absolute = value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value);
    const base = segments(this.directory);
    const target = segments(absolute ? value : `${this.directory}/${value}`);
    const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
    const inside =
      base !== null && target !== null && target.length >= base.length && base.every((segment, i) => same(segment, target[i]!));
    if (!inside) throw new GitError("invalid_argument", `Refusing ${label} outside the repository: ${value}`);
  }

  private async git(args: string[], options?: CommandOptions): Promise<string> {
    // Defense in depth: disable the `ext::` remote helper for every invocation
    // so a transport helper can never execute a command even if a future call
    // path forgets to validate its remote.
    const result = await this.runner.run(
      "git",
      ["-c", "protocol.ext.allow=never", "-C", this.directory, "--no-pager", ...args],
      options,
    );
    return result.stdout;
  }

  async info(options?: CommandOptions): Promise<RepositoryInfo> {
    const root = (await this.git(["rev-parse", "--show-toplevel"], options)).trim();
    const bare = (await this.git(["rev-parse", "--is-bare-repository"], options)).trim() === "true";
    const branch = (await this.git(["branch", "--show-current"], options)).trim() || null;
    let head: string | null = null;
    try {
      head = (await this.git(["rev-parse", "HEAD"], options)).trim();
    } catch {
      // An initialized repository may have no commits yet.
    }
    return { root, bare, branch, head };
  }

  async status(options?: CommandOptions): Promise<WorkingTreeStatus> {
    const output = await this.git(["status", "--porcelain=v2", "--branch", "-z"], options);
    const records = output.split("\0").filter(Boolean);
    let branch: string | null = null;
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    const files: FileChange[] = [];
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      if (record.startsWith("# branch.head ")) branch = record.slice(14) === "(detached)" ? null : record.slice(14);
      else if (record.startsWith("# branch.upstream ")) upstream = record.slice(18);
      else if (record.startsWith("# branch.ab ")) {
        const match = record.match(/\+(\d+) -(\d+)/);
        ahead = Number(match?.[1] ?? 0);
        behind = Number(match?.[2] ?? 0);
      } else if (record.startsWith("? ")) {
        files.push({ path: record.slice(2), index: null, worktree: "untracked" });
      } else if (record.startsWith("1 ") || record.startsWith("2 ")) {
        const parts = record.split(" ");
        const xy = parts[1]!;
        const path = parts.slice(record.startsWith("2 ") ? 9 : 8).join(" ");
        const file: FileChange = {
          path,
          index: parseChange(xy[0]!),
          worktree: parseChange(xy[1]!),
        };
        if (record.startsWith("2 ") && records[i + 1]) file.previousPath = records[++i];
        files.push(file);
      } else if (record.startsWith("u ")) {
        files.push({ path: record.split(" ").slice(10).join(" "), index: "conflicted", worktree: "conflicted" });
      }
    }
    return { branch, upstream, ahead, behind, files, clean: files.length === 0 };
  }

  async log(query: LogQuery = {}): Promise<Commit[]> {
    const format = [`%H`, `%h`, `%P`, `%an`, `%ae`, `%aI`, `%s`].join("%x00") + RECORD;
    const args = ["log", `--format=${format}`, `--max-count=${query.limit ?? 50}`, `--skip=${query.skip ?? 0}`];
    if (query.ref) {
      assertNotOption(query.ref, "log ref");
      args.push(query.ref);
    }
    const output = await this.git(args, query);
    return records(output).map((record) => {
      const [id, shortId, parents, authorName, authorEmail, authoredAt, subject] = fields(record, LOG_FIELD, 7);
      return {
        id: id!,
        shortId: shortId!,
        parents: parents ? parents.split(" ") : [],
        authorName: authorName!,
        authorEmail: authorEmail!,
        authoredAt: authoredAt!,
        subject: subject!,
      };
    });
  }

  async diff(query: DiffQuery = {}): Promise<Diff> {
    // --date-order changes nothing in a diff, but `git diff --no-index` rejects it.
    // git switches to that mode by itself when two arguments point outside the
    // repository, which would make this method a way to read any file on the
    // machine, so the option pins every call to the repository.
    // --no-textconv: a repository's config can name a textconv program.
    // --submodule=short: git's default. The inline format starts a second git in the
    // submodule, which these options do not reach.
    const args = ["diff", "--no-ext-diff", "--binary", "--no-textconv", "--submodule=short", "--date-order"];
    if (query.staged) args.push("--cached");
    if (query.from) {
      assertNotOption(query.from, "diff ref");
      this.assertInsideDirectory(query.from, "diff ref");
      args.push(query.from);
    }
    if (query.to) {
      assertNotOption(query.to, "diff ref");
      this.assertInsideDirectory(query.to, "diff ref");
      args.push(query.to);
    }
    if (query.paths?.length) {
      for (const path of query.paths) this.assertInsideDirectory(String(path), "diff path");
      args.push("--", ...query.paths);
    }
    const patch = await this.git(args, query);
    return { patch, files: diffFiles(patch) };
  }

  async branches(options?: CommandOptions): Promise<Branch[]> {
    const format = ["%(refname:short)", "%(HEAD)", "%(objectname)", "%(upstream:short)", "%(refname)"].join(FIELD) + RECORD;
    const output = await this.git(["for-each-ref", `--format=${format}`, "refs/heads", "refs/remotes"], options);
    return records(output).map((record) => {
      const [name, head, target, upstream, refname] = fields(record, FIELD, 5);
      return { name: name!, current: head === "*", remote: refname!.startsWith("refs/remotes/"), target: target!, upstream: upstream || undefined };
    });
  }

  async stage(paths: string[], options: MutationOptions = {}): Promise<void | OperationProposal> {
    if (options.pendingMode === "propose") return { operation: "stage", arguments: { paths }, summary: `Stage ${paths.length} path(s)` };
    await this.git(["add", "--", ...paths], options);
  }

  async unstage(paths: string[], options: MutationOptions = {}): Promise<void | OperationProposal> {
    if (options.pendingMode === "propose") return { operation: "unstage", arguments: { paths }, summary: `Unstage ${paths.length} path(s)` };
    await this.git(["restore", "--staged", "--", ...paths], options);
  }

  async commit(message: string, options: MutationOptions = {}): Promise<Commit | OperationProposal> {
    if (options.pendingMode === "propose") return { operation: "commit", arguments: { message }, summary: `Commit staged changes: ${message}` };
    await this.git(["commit", "--message", message], options);
    return (await this.log({ ...options, limit: 1 }))[0]!;
  }

  async checkout(target: string, options: MutationOptions = {}): Promise<void | OperationProposal> {
    assertNotOption(target, "checkout target");
    if (options.pendingMode === "propose") return { operation: "checkout", arguments: { target }, summary: `Check out ${target}` };
    await this.git(["checkout", target], options);
  }

  async fetch(remote = "origin", options: MutationOptions = {}): Promise<void | OperationProposal> {
    assertSafeRemote(remote);
    if (options.pendingMode === "propose") {
      const shown = scrubRemote(remote);
      return { operation: "fetch", arguments: { remote: shown }, summary: `Fetch ${shown}` };
    }
    await this.git(["fetch", "--progress", remote], options);
  }

  async pull(remote?: string, branch?: string, options: MutationOptions = {}): Promise<void | OperationProposal> {
    if (remote) assertSafeRemote(remote);
    if (branch) assertNotOption(branch, "branch");
    const args = [remote, branch].filter((value): value is string => Boolean(value));
    if (options.pendingMode === "propose") return { operation: "pull", arguments: { remote: remote ? scrubRemote(remote) : null, branch: branch ?? null }, summary: "Pull remote changes" };
    await this.git(["pull", "--ff-only", ...args], options);
  }

  async push(remote = "origin", branch?: string, options: MutationOptions = {}): Promise<void | OperationProposal> {
    assertSafeRemote(remote);
    if (branch) assertNotOption(branch, "branch");
    if (options.pendingMode === "propose") {
      const shown = scrubRemote(remote);
      return { operation: "push", arguments: { remote: shown, branch: branch ?? null }, summary: `Push to ${shown}` };
    }
    await this.git(["push", "--progress", remote, ...(branch ? [branch] : [])], options);
  }
}

/**
 * The files a patch changes, by the name each has afterwards.
 *
 * `diff --git a/X b/Y` cannot be split at ` b/`, because a path may contain it.
 * A rename or a copy names its target on a line of its own; in every other
 * header both halves are the same path, so its length says where it splits.
 * Every line of a file's content starts with a space, `+` or `-`, so none of it
 * can pass for one of these lines. The pattern avoids the `m` flag, which would
 * also start a line after a carriage return inside that content.
 */
function diffFiles(patch: string): string[] {
  const files: (string | null)[] = [];
  for (const [, kind, text = ""] of patch.matchAll(/(?:^|\n)(diff --git|rename to|copy to) ([^\n]*)/g)) {
    if (kind !== "diff --git") {
      files[files.length - 1] = text;
      continue;
    }
    const path = text.slice(2, 2 + (text.length - 5) / 2);
    files.push(text === `a/${path} b/${path}` ? path : null);
  }
  // A path git writes in quotes is left out.
  return files.filter((file): file is string => file !== null && !file.startsWith('"'));
}
