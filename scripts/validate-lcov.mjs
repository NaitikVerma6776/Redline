import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

// Validate the same report that the scanner will import, relative to the checkout.
function validateLcov() {
  const root = realpathSync(process.cwd());
  const report = readFileSync(resolve(root, "coverage/lcov.info"), "utf8");
  const files = new Set();
  let coveredLines = 0;
  let source = null;
  let lines = new Set();
  for (const line of report.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      if (source !== null) throw new Error("Unterminated LCOV record.");
      const file = realpathSync(resolve(root, line.slice(3)));
      const path = relative(root, file).split(sep).join("/");
      if (isAbsolute(path) || path.startsWith("../") || !statSync(file).isFile() ||
          !(/^(src\/.*\.ts|dashboard\/.*\.js)$/.test(path)) ||
          /(^|\/)(node_modules|dist|coverage|tests|planning|evidence)(\/|$)/.test(path) ||
          path.endsWith(".d.ts") || files.has(path)) {
        throw new Error("Invalid or duplicate LCOV production source.");
      }
      source = path;
      lines = new Set();
    } else if (line.startsWith("DA:")) {
      const match = /^DA:([1-9]\d*),(\d+)(?:,.*)?$/.exec(line);
      if (source === null || !match || lines.has(match[1])) throw new Error("Invalid LCOV line data.");
      lines.add(match[1]);
      if (Number(match[2]) > 0) coveredLines += 1;
    } else if (line === "end_of_record") {
      if (source === null || lines.size === 0) throw new Error("Empty LCOV source record.");
      files.add(source);
      source = null;
    }
  }
  if (source !== null || files.size === 0 || coveredLines === 0) {
    throw new Error("LCOV report is incomplete or has no covered production lines.");
  }
  return { files: files.size, coveredLines };
}

try {
  const result = validateLcov();
  console.log(`LCOV validated: ${result.files} production files, ${result.coveredLines} covered lines.`);
} catch (error) {
  console.error(`LCOV validation failed: ${error.message}`);
  process.exitCode = 1;
}
