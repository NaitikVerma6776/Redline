import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const validator = fileURLToPath(new URL("../scripts/validate-lcov.mjs", import.meta.url));

for (const scenario of [
  { name: "missing", report: null, success: false },
  { name: "empty", report: "", success: false },
  { name: "malformed", report: "SF:src/example.ts\nDA:1,nope\nend_of_record\n", success: false },
  { name: "non-production", report: "SF:tests/example.ts\nDA:1,1\nend_of_record\n", success: false },
  { name: "zero hits", report: "SF:src/example.ts\nDA:1,0\nend_of_record\n", success: false },
  { name: "truncated", report: "SF:src/example.ts\nDA:1,1\n", success: false },
  { name: "valid", report: "SF:src/example.ts\nDA:1,1\nend_of_record\n", success: true },
]) {
  test(`LCOV validator handles ${scenario.name} reports`, async () => {
    const root = await mkdtemp(join(tmpdir(), "nightshift-lcov-"));
    try {
      for (const dir of ["src", "tests", "coverage"]) await mkdir(join(root, dir));
      await writeFile(join(root, "src", "example.ts"), "export const value = 1;\n");
      await writeFile(join(root, "tests", "example.ts"), "export const value = 1;\n");
      if (scenario.report !== null) await writeFile(join(root, "coverage", "lcov.info"), scenario.report);
      const result = spawnSync(process.execPath, [validator], { cwd: root, encoding: "utf8" });
      assert.equal(result.status === 0, scenario.success, result.stderr || result.stdout);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
