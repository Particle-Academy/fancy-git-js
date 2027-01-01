# Changelog

All notable changes to `@particle-academy/fancy-git` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Pre-1.0: breaking changes land in MINOR releases.** Read the entry, not the
> version number.

> **History before 0.2.0 is not recorded here.** This file starts at the release
> that introduced it; earlier versions are described by their git tags.

## [Unreleased]

## [0.4.2] - 2027-01-01

### Security

- **Hooks set in git config are now off too.** Only hook files were off by default, and
  git 2.54 and newer also take hooks from config.

  **What you must do:** upgrade. If you need such hooks, pass
  `new NodeProcessRunner({ allowHooks: true })` for repositories you trust. If you have
  git 2.54, move to a newer git: 2.54 may not be able to switch these hooks off. A
  `ProcessRunner` of your own that uses `NodeProcessRunner.gitEnvironment()` gets this too; any
  other must set `hook.<event>.enabled=false` for each hook event itself.
- **`GitRepository.diff()` no longer runs a program that a submodule's config names.** It
  could do so when git was set to show submodule changes in full.

  **What you must do:** upgrade. If you set `diff.submodule` in your git config,
  `diff()` no longer uses it: a submodule always shows as its old and new commit.

### Changed

- **Docs:** `AGENTS.md` lists more of the programs a repository's config can still
  start. Nothing to do.

## [0.4.1] - 2026-12-23

### Fixed

- **The LICENSE file carries the full MIT text.** It was shortened before. The licence itself is unchanged, so there is nothing to do.
- `diff()` names a file correctly when its path contains ` b/`, such as
  `lib b/x.txt`. It used to report `x.txt b/lib b/x.txt`. Nothing to do.
- A carriage return inside a changed file can no longer add a name to
  `diff().files` that is not in the patch.

## [0.4.0] - 2026-12-22

### Fixed

- Preserve the third-party checker exit code through checkout cleanup on Windows CI; a failed check can no longer report success.

### Security

- **`GitRepository.diff()` could read files outside the repository.** When two
  refs or paths named files outside the repository, git switched to comparing
  plain files and the result (or the error) carried their contents. `diff()` now
  always compares inside the repository, keeps paths after `--`, and refuses a
  ref or path that leads outside the repository directory with
  `invalid_argument`. **What to do:** upgrade. If you passed paths relative to a
  directory above the one you gave `GitRepository`, pass them relative to that
  directory instead.
- **`redactSecrets()` could hang on hostile text.** One pattern took quadratic
  time on certain long runs of characters, and git and remote servers decide
  what text an error carries, so a crafted message could block the event loop
  for minutes. Every pattern is now linear; what is redacted on normal text is
  unchanged. **What to do:** upgrade; nothing else.
- **A proposal repeated a credential written into a remote URL.** `fetch()`,
  `pull()` and `push()` with `pendingMode: "propose"` put the remote, as given,
  into the proposal's `arguments` and `summary`, so `https://user:token@host/...`
  reached whatever showed, logged or forwarded the proposal. The proposal now
  carries the URL without its credential: no userinfo on an http(s) URL, no
  password on any other scheme, and known token shapes redacted. Running the
  operation still uses the remote exactly as given. **What to do:** upgrade. A
  proposal built from a credential URL no longer replays with that credential;
  use a named remote or a git credential helper instead of a credential in the
  URL.
- **BREAKING: hooks no longer run by default. A repository could make the
  package run programs it names in its own config.** Hooks (`post-checkout`, `pre-commit`, `commit-msg`, `post-commit`,
  `pre-push`, ...), `core.fsmonitor` during `status()`, a diff `textconv` driver
  during `diff()`, and `gpg.program` through `log.showSignature` during `log()`
  all ran, so opening an untrusted repository was enough to run them. `NodeProcessRunner`
  now turns these off for every command, through `GIT_CONFIG_*` variables that
  outrank the repository's config: hooks off, `core.fsmonitor=false`,
  `log.showSignature=false`, and the `fd::` transport refused next to `ext::`.
  git no longer prompts for a password. `diff()` also passes `--no-textconv`.
  Needs git 2.31 or newer. **What to do:** upgrade. If you rely on hooks, pass
  `new NodeProcessRunner({ allowHooks: true })` for repositories you trust; with
  Git LFS you need this, or `push()` does not upload the LFS files. A `ProcessRunner` of your own does not get these settings; add them
  yourself (see `NodeProcessRunner.gitEnvironment()`). **Still not covered:**
  content filters (which `status()` and `diff()` also run), `gpg.program` in a signed `commit()`, `core.sshCommand`,
  credential helpers and a remote's `uploadpack` / `receivepack`. `AGENTS.md`
  lists which methods run them.
- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

### Changed

- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.
- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.
- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.
- CI: re-pin org third-party allowlist to 2614224

## [0.3.3] - 2026-11-02

### Security

- **Text in a commit can no longer forge fields or commits in `log()`.** An author
  name or a subject can contain the separators `log()` used, so a repository could
  add a row with an id of its choosing, or shift a commit's fields so that its
  `authorEmail` and `authoredAt` held text of its choosing. A host displaying that
  history showed the forged values. Fields are now separated by NUL, which git does
  not print from a commit's text, and such text stays in the field it was written
  in. Matches `particle-academy/fancy-git` 0.4.1.

  **What you must do:** nothing, unless you assert on the exact command through a
  custom `ProcessRunner`, or feed `log()` canned output, in which case the
  `--format` argument has changed and fields are now NUL-separated.

### Fixed

- **`log()` no longer trims a subject.** A subject ending in a vertical tab, a form
  feed, a non-breaking space or similar lost that character, and one holding a
  separator was cut short. Records now split on the separator and its newline, and
  nothing else is trimmed. `branches()` splits the same way. CRLF output and a final
  record without its newline are accepted.

  **What you must do:** nothing.

- **Output that is not a record is now a `GitError` in `log()` and `branches()`.**
  It used to become a row of `undefined` fields, or a `TypeError` in `branches()`.
  git does not print such output, so this only reaches a custom `ProcessRunner`.

  **What you must do:** nothing.

- `tests/real-git-output.test.ts` runs `log`, `branches`, `status`, `info` and `diff`
  against real repositories. `status()` was checked for the loss of a file named `0`
  that `fancy-git-php` had, and did not have it here; the case stays pinned.

## [0.3.2] - 2026-11-02

### Fixed

- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

### Security

- **`NodeProcessRunner` now runs `git` by absolute path.** On Windows a bare `git`
  could run a same-named executable from the current directory instead of the
  real program, so a repository could decide what ran when a process was started
  inside it. The runner now finds `git` on `PATH` once per process, reading only
  absolute entries, and never the current directory or the repository. If it
  finds none it fails with a `GitError` (`not_found`) rather than falling back.
  A batch-file `git` was already never run by this package and still is not; the
  error now says so when it is all that `PATH` holds.

  **What you must do:** nothing, unless the only `git` you have is in the current
  directory or on a relative `PATH` entry. Then add it to `PATH` by absolute path,
  or pass a `ProcessRunner` that calls your own copy. A custom `ProcessRunner`
  keeps working unchanged: it still receives the name `git`.

- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.
- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 8.3.5 (was 8.2.2), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## [0.3.1] — 2026-09-13

### Fixed

- **Error-message redaction no longer blanks ordinary provider text.** It removed
  the word after any "token", "password" or "Bearer", so GitLab's
  "Token scope insufficient" reached you as "[REDACTED] insufficient", and
  "use a token instead of a password" lost half its words. Redaction now matches
  credentials by their shape or their context instead.

  **What you must do:** nothing, unless you matched on the old output. A redacted
  header now keeps its name and scheme — `Authorization: Bearer [REDACTED]`
  rather than `Authorization: [REDACTED]` — so a test asserting the old string
  needs the new one.

### Security

- **Redaction now catches secrets it used to let through:** a `PRIVATE-TOKEN:`,
  `JOB-TOKEN:` or `DEPLOY-TOKEN:` header whose value has no `glpat-` prefix,
  `Authorization: Basic …`, credentials in a query string or assignment
  (`private_token=`, `access_token=`, `password=`, `client_secret=`), GitHub
  fine-grained PATs (`github_pat_…`), and GitLab's other token kinds (`glcbt-`,
  `gldt-`, `gloas-`, `glrt-`, `glptt-`, `glft-` and the rest). Classic GitHub
  tokens, `glpat-`, bearer values and URL userinfo are still caught.

  **What you must do:** nothing. The cases are pinned in
  `tests/fixtures/redaction-cases.json`, shared byte-for-byte with
  `particle-academy/fancy-git` 0.3.1 so the PHP and Node runtimes redact
  identically.

## [0.3.0] — 2026-08-07

### Changed

- **BREAKING — Node 20 is no longer supported.** `engines.node` moves from `>=20` to `>=22`.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## [0.2.0] - 2026-07-31

### Added

- **`IssueProvider` — issue tracking, as an OPTIONAL capability.**
  `listIssues`, `getIssue`, `createIssue`, `updateIssue`, `commentOnIssue`, plus
  the `Issue` / `IssueDetails` / `CreateIssueInput` / `UpdateIssueInput` /
  `IssueQuery` types and a `supportsIssues()` guard.

  **No action required, and nothing breaks.** It is deliberately a *separate*
  interface rather than five methods added to `GitProvider`: that interface is
  implemented by every provider, including ones outside this package, and adding
  to it would break each of them at compile time for a capability many hosts do
  not offer. A self-hosted remote with no tracker is a perfectly good
  `GitProvider`.

  An adapter opts in, and a caller asks before reaching for it:

  ```ts
  import { supportsIssues } from "@particle-academy/fancy-git";

  if (supportsIssues(provider)) {
    await provider.createIssue(ref, { title: "Broken" });
  }
  ```

  The normalized shape is thinner than any one host's model on purpose. GitHub
  has milestones and state reasons, GitLab has weights and epics, Bitbucket has
  kinds and priorities — none of which survive a move between hosts. What they
  all agree on is normalized; the rest belongs in `extensions`, where a consumer
  that knows its host can reach it without the contract pretending it is
  portable.

  Implemented by `@particle-academy/fancy-git-github` 0.2.0. The GitLab and
  Bitbucket adapters do not implement it yet, and `supportsIssues()` reports
  that honestly rather than failing at call time.

[0.2.0]: https://github.com/Particle-Academy/fancy-git-js/releases/tag/v0.2.0
