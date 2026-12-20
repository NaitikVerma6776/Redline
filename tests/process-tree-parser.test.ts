import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUnixProcessList } from "../src/adapters/process-tree.js";

test("parses process IDs and preserves the remaining started-at fields", () => {
  assert.deepEqual(
    parseUnixProcessList("  123  45  Sun Dec 20 20:00:00 2026\r\n678\t9\tMon Dec 21 01:02:03 2026\n"),
    [
      { pid: 123, parentPid: 45, startedAt: "Sun Dec 20 20:00:00 2026" },
      { pid: 678, parentPid: 9, startedAt: "Mon Dec 21 01:02:03 2026" },
    ],
  );
});

test("skips malformed process-list rows", () => {
  assert.deepEqual(
    parseUnixProcessList(
      "not-a-pid 45 Sun Dec 20 20:00:00 2026\n123 parent Sun Dec 20 20:00:00 2026\n123 45\n999999999999999999999 45 timestamp\n",
    ),
    [],
  );
});
