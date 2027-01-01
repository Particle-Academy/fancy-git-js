import { spawn } from "node:child_process";
import type { CommandOptions } from "./types.js";
import { GitError, classifyGitError } from "./errors.js";
import { resolveExecutable } from "./executable.js";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProcessRunner {
  run(command: string, args: string[], options?: CommandOptions): Promise<ProcessResult>;
}

/**
 * Every hook event git runs. core.hooksPath covers hook files only, and git 2.54 and
 * newer also take hooks from config, so each event is switched off by name. Git
 * versions without that switch ignore it.
 */
const HOOK_EVENTS = [
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit",
  "prepare-commit-msg", "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge",
  "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update",
  "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "post-index-change",
];

export interface NodeProcessRunnerOptions {
  /**
   * Run the repository's hooks. Off by default, because a hook is a program the
   * repository itself names. Git LFS needs them; turn them on only for a
   * repository you trust.
   */
  allowHooks?: boolean;
}

export class NodeProcessRunner implements ProcessRunner {
  private readonly allowHooks: boolean;

  constructor(options: NodeProcessRunnerOptions = {}) {
    this.allowHooks = options.allowHooks ?? false;
  }

  /**
   * Settings that outrank the repository's own config, and the variables that
   * carry them. Each setting stops a command from running a program the
   * repository names: core.fsmonitor (status), log.showSignature (log runs
   * gpg.program), the fd:: transport next to ext::, and hooks unless the host
   * asked for them. They travel as GIT_CONFIG_COUNT (git 2.31 or newer) after any
   * the host already passes, so the argument list does not change. git never
   * prompts for a password, since nothing could answer.
   */
  private gitEnvironment(): Record<string, string> {
    const settings: Array<[string, string]> = [
      ["core.fsmonitor", "false"],
      ["log.showSignature", "false"],
      ["protocol.ext.allow", "never"],
      ["protocol.fd.allow", "never"],
    ];
    if (!this.allowHooks) {
      settings.push(["core.hooksPath", "/dev/null"]);
      for (const event of HOOK_EVENTS) settings.push([`hook.${event}.enabled`, "false"]);
    }
    const given = process.env.GIT_CONFIG_COUNT ?? "";
    const first = /^\d+$/.test(given) ? Number(given) : 0;
    const env: Record<string, string> = {};
    settings.forEach(([key, value], offset) => {
      env[`GIT_CONFIG_KEY_${first + offset}`] = key;
      env[`GIT_CONFIG_VALUE_${first + offset}`] = value;
    });
    env.GIT_CONFIG_COUNT = String(first + settings.length);
    env.GIT_TERMINAL_PROMPT = process.env.GIT_TERMINAL_PROMPT ?? "0";
    return env;
  }

  async run(command: string, args: string[], options: CommandOptions = {}): Promise<ProcessResult> {
    // A bare name would let Windows pick a same-named file in the working
    // directory; see executable.ts. A host's own runner never comes through here.
    const executable = resolveExecutable(command);
    const env = { ...process.env, ...this.gitEnvironment() };
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { shell: false, windowsHide: true, env });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      const timeout = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, options.timeoutMs)
        : undefined;
      const abort = () => child.kill();
      options.signal?.addEventListener("abort", abort, { once: true });
      child.on("error", reject);
      child.on("close", (code) => {
        if (timeout) clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abort);
        if (options.signal?.aborted) return reject(new GitError("cancelled", "Git operation cancelled."));
        if (timedOut) return reject(new GitError("cancelled", "Git operation timed out."));
        const exitCode = code ?? 1;
        if (exitCode !== 0) return reject(classifyGitError(stderr || stdout, exitCode));
        resolve({ stdout, stderr, exitCode });
      });
    });
  }
}
