import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const POLICY_URL = new URL("../tirion-settings.toml", import.meta.url);

function stringArray(policy: string, key: "allow" | "ask" | "deny"): string[] {
  const match = policy.match(new RegExp(`^${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m"));
  const body = match?.[1];
  assert.ok(body !== undefined, `Tirion policy must define ${key} as a TOML array.`);
  return [...body.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)].map((item) => item[1] ?? "");
}

test("Tirion policy permits only the dedicated Nightshift MCP broker", async () => {
  const policy = await readFile(POLICY_URL, "utf8");
  assert.deepEqual(stringArray(policy, "allow"), ["MCP(mcp__nightshift_broker__*)"]);
  assert.doesNotMatch(policy, /MCP\(mcp__\*__\*\)/);
  assert.match(policy, /\[access_profiles\.nightshift_broker_only\]/);
  assert.match(policy, /mcp\s*=\s*"ask"/);
});

test("Tirion policy denies native workspace, execution, and alternate access categories", async () => {
  const policy = await readFile(POLICY_URL, "utf8");
  const denied = new Set(stringArray(policy, "deny"));
  for (const rule of [
    "Read(**)",
    "Search(**)",
    "Edit(**)",
    "Bash(*)",
    "Graph(*)",
    "NetCommand(*)",
    "WebFetch(*)",
    "WebSearch(*)",
    "Net(*)",
    "Resource(*)",
    "Browser(*)",
    "Computer(*)",
    "InstructionScope(*)",
    "Memory(*)",
    "Publish(*)",
    "Agent(*)",
  ]) {
    assert.ok(denied.has(rule), `Tirion policy must deny ${rule}.`);
  }
  assert.equal(denied.size, 16, "Unexpected permission routes must not be silently added.");
  for (const invalidRule of ["Git(*)", "Compiler(*)", "Destructive(*)"]) {
    assert.equal(denied.has(invalidRule), false);
    assert.equal(policy.includes(`"${invalidRule}"`), false, `${invalidRule} is a capability, not a valid permission rule.`);
  }
  for (const capability of ["read", "search", "ignored_search", "edit", "shell", "network", "git", "compiler", "destructive"]) {
    assert.match(policy, new RegExp(`^${capability}\\s*=\\s*"deny"$`, "m"));
  }
  const profile = policy.split("[access_profiles.nightshift_broker_only]")[1] ?? "";
  assert.doesNotMatch(profile, /^(?:browser|computer_use)\s*=/m);
});
