# Fancy Git

Framework-agnostic TypeScript contracts and local Git operations for the Fancy
Git package family.

```ts
import { GitRepository } from "@particle-academy/fancy-git";

const repository = new GitRepository(process.cwd());
console.log(await repository.status());
```

`NodeProcessRunner` runs the `git` it finds on an absolute `PATH` entry, once per
process. The current directory and the repository are never searched, and a
batch-file `git` is not run: if nothing else is on `PATH` you get a `GitError`
with code `not_found`. To use a particular git, give `GitRepository` your own
`ProcessRunner`, or call `NodeProcessRunner.run()` with an absolute path.

Hooks are off by default, because a hook is a program the repository itself names.
For a repository you trust that needs them (Git LFS does, to upload files on
`push()`), give `GitRepository` a `new NodeProcessRunner({ allowHooks: true })`.
`NodeProcessRunner` also turns off `core.fsmonitor`, `log.showSignature`, the `ext::`
and `fd::` transports and password prompts. It needs git 2.31 or newer. Hooks set in
git config, which git takes from 2.54 on, are switched off by git's
`hook.<event>.enabled` setting; 2.54 itself may not have it, so use a newer one.

A `ProcessRunner` of your own gets none of this. Set `core.hooksPath=/dev/null`,
`hook.<event>.enabled=false` for each hook event, `core.fsmonitor=false`,
`log.showSignature=false`, `protocol.ext.allow=never` and `protocol.fd.allow=never`
through git's `GIT_CONFIG_COUNT` variables, and `GIT_TERMINAL_PROMPT=0`.

This does not make a repository folder from someone else safe to open. Programs its
config names for content filters (in `status()`, `diff()`, `stage()`, `commit()`,
`checkout()` and `pull()`), for signing in `commit()`, and for ssh and logins still
run, because Git LFS, signed commits and ordinary logins need them. Open such a
folder only in a sandbox.

Mutations support `{ pendingMode: "propose" }`, returning a JSON-friendly
proposal without changing the repository. Provider integrations are separate
packages so the core has no GitHub, GitLab, or Bitbucket SDK dependency.
