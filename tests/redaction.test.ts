import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitError, classifyGitError, redactSecrets } from "../src/errors.js";

/**
 * Error-message redaction, in both directions.
 *
 * The cases live in `tests/fixtures/redaction-cases.json`, a byte-for-byte copy
 * of the one fancy-git-php's RedactionTest reads, so the two runtimes are held
 * to the same table. `{}` splits token-shaped fakes so secret scanners do not
 * flag the file, and is removed here before use.
 */

interface Case {
  id: string;
  input: string;
  expected?: string;
}

const table = JSON.parse(readFileSync(new URL("./fixtures/redaction-cases.json", import.meta.url), "utf8")) as { redacts: Case[]; keeps: Case[] };
const unsplit = (value: string) => value.replaceAll("{}", "");

describe("redactSecrets", () => {
  it.each(table.redacts.map((c) => [c.id, c] as const))("redacts a real secret: %s", (_, c) => {
    const redacted = redactSecrets(unsplit(c.input));

    expect(redacted).toBe(unsplit(c.expected!));
    expect(redacted).toContain("[REDACTED]");
  });

  it.each(table.keeps.map((c) => [c.id, c] as const))("keeps ordinary provider text intact: %s", (_, c) => {
    expect(redactSecrets(unsplit(c.input))).toBe(unsplit(c.input));
  });

  // Text from git and from remote servers is not ours, and a quadratic pattern on
  // it hangs the caller. Each case runs in a child with a hard timeout, because a
  // regex that backtracks blocks the event loop and no in-process timeout fires.
  // The child runs src/errors.ts, transpiled here with the TypeScript compiler.
  describe("on hostile text", () => {
    const secret = "hunter2-not-a-shape";
    let dir = "";
    let module = "";

    beforeAll(() => {
      dir = mkdtempSync(join(realpathSync.native(tmpdir()), "fancy-git-redact-"));
      const source = readFileSync(new URL("../src/errors.ts", import.meta.url), "utf8");
      module = join(dir, "errors.mjs");
      writeFileSync(module, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
      writeFileSync(
        join(dir, "child.mjs"),
        [
          "import { readFileSync, writeFileSync } from 'node:fs';",
          "const { redactSecrets } = await import(new URL('./errors.mjs', import.meta.url));",
          "const text = readFileSync(process.argv[2], 'utf8');",
          "const started = performance.now();",
          "const safe = redactSecrets(text);",
          "writeFileSync(process.argv[3], safe);",
          "process.stdout.write(String((performance.now() - started) / 1000));",
          "",
        ].join("\n"),
      );
    });

    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it.each([
      ["a-", "a-".repeat(400_000)],
      ["a", "a".repeat(800_000)],
      ["https://", "https://".repeat(100_000)],
      ["://", "://".repeat(200_000)],
      ["https://a:", "https://a:".repeat(80_000)],
      ["bearer ", "bearer ".repeat(100_000)],
      ["authorization:", "authorization:".repeat(60_000)],
      ["spaces", " ".repeat(800_000)],
      ["at signs", "@".repeat(800_000)],
      ["userinfo", "https://" + "a@".repeat(400_000)],
      ["bearer then spaces", "bearer" + " ".repeat(800_000)],
      ["gl", "gl".repeat(400_000)],
      ["private-token then spaces", "private-token" + " ".repeat(800_000)],
    ])("stays redacted and fast: %s", (name, hostile) => {
      const input = join(dir, `${name.replace(/\W/g, "_")}.in`);
      const output = join(dir, `${name.replace(/\W/g, "_")}.out`);
      writeFileSync(input, `Authorization: Bearer ${secret}\n${hostile}\npassword=${secret}`);

      let seconds = "";
      try {
        seconds = execFileSync(process.execPath, [join(dir, "child.mjs"), input, output], { encoding: "utf8", timeout: 20_000 });
      } catch (error) {
        throw new Error(`redaction did not finish within 20 seconds on ${name}: ${(error as Error).message.slice(0, 200)}`);
      }
      expect(Number(seconds)).toBeLessThan(3);
      expect(readFileSync(output, "utf8")).not.toContain(secret);
    }, 30_000);
  });

  it("is applied to every GitError message", () => {
    const token = unsplit("gl{}pat-FAKEfakeFAKEfake1234");

    expect(new GitError("auth", `PRIVATE-TOKEN: ${token}`).message).toBe("PRIVATE-TOKEN: [REDACTED]");
    expect(classifyGitError(`fatal: Authentication failed for 'https://oauth2:${token}@gitlab.com/a/b.git/'`).message).not.toContain(token);
    expect(new GitError("auth", "Token scope insufficient").message).toBe("Token scope insufficient");
  });
});
