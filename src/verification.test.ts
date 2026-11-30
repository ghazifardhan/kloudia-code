import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setToolPermissionHandler } from "./tools";
import { snapshotChanges, verifyChanges } from "./verification";

test("verify matching tests after editing an already-dirty file and report actual outcomes", async () => {
  const root = await mkdtemp(join(tmpdir(), "kloudia-test-selection-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await writeFile(join(root, "sample.js"), "module.exports = 0;");
    await writeFile(join(root, "sample.test.js"), 'require("node:assert").equal(require("./sample"), 1);');
    await writeFile(join(root, "unrelated.test.js"), 'throw Error("unrelated");');

    const before = await snapshotChanges(root);
    await writeFile(join(root, "sample.js"), "module.exports = 1;\n");
    const after = await snapshotChanges(root);
    expect(before?.get("sample.js")).not.toEqual(after?.get("sample.js"));
    expect(before?.get("unrelated.test.js")).toEqual(after?.get("unrelated.test.js"));

    setToolPermissionHandler(async () => "yes");
    const success = await verifyChanges(root, ["sample.js"]);
    expect(success).toEqual({ report: "PASS node --test ./sample.test.js", failed: false });

    await writeFile(join(root, "sample.js"), "module.exports = 2;");
    const failure = await verifyChanges(root, ["sample.js"]);
    expect(failure.failed).toBe(true);
    expect(failure.report).toContain("FAIL node --test ./sample.test.js");

    setToolPermissionHandler(async () => "no");
    expect((await verifyChanges(root, ["sample.js"])).report).toContain("Skipped");
    expect((await verifyChanges(root, ["README.md"])).report).toBe("No related test command found.");
  } finally {
    setToolPermissionHandler(null);
    await rm(root, { recursive: true, force: true });
  }
});
