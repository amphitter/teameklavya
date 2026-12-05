#!/usr/bin/env node
/**
 * Parse every JavaScript file in the backend with `node --check`.
 *
 *   node scripts/syntax-check.js
 *
 * A file that does not parse takes the whole server down at require() time, so
 * this is the cheapest gate there is: it needs no database, no network and no
 * test doubles, and it catches a broken merge or a truncated file before any
 * suite runs.
 *
 * Skipped: node_modules, uploads, coverage, and anything git ignores
 * (scratch files are not the gate's business).
 */
"use strict";

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", "uploads", "coverage", ".git", "dist", "build"]);

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const files = walk(ROOT, []).sort();
const failures = [];

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    failures.push({ file: path.relative(ROOT, file), message: (result.stderr || "").trim().split("\n").slice(0, 4).join(" ") });
  }
}

if (failures.length) {
  console.error(`\n✖ ${failures.length} file(s) do not parse:\n`);
  for (const failure of failures) console.error(`  ${failure.file}\n    ${failure.message}`);
  process.exit(1);
}

console.log(`syntax-check: ${files.length} files parse cleanly`);
