#!/usr/bin/env node
/**
 * Run several test files one after another and report each one.
 *
 *   node scripts/run-suites.js [--keep-going] tests/a.selftest.js tests/b.e2e.js …
 *
 * Used for the suites CI cannot make blocking yet (the legacy gates that
 * already fail on main, and the suites that need a real MongoDB). With
 * --keep-going every suite runs even after a failure, so one report shows the
 * whole picture instead of stopping at the first red line.
 *
 * Each suite runs in its own process, as it would from the command line: they
 * set their own environment and boot their own servers.
 */
"use strict";

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const keepGoing = args.includes("--keep-going");
const files = args.filter((arg) => !arg.startsWith("--"));

if (!files.length) {
  console.error("usage: node scripts/run-suites.js [--keep-going] <test file> …");
  process.exit(2);
}

const results = [];
for (const file of files) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.resolve(ROOT, file)], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15 * 60 * 1000,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const failed = result.status !== 0;

  const summary =
    ((result.stdout || "")
      .split("\n")
      .filter((line) => /(passed|failed|checks|crashed)/i.test(line))
      .pop() || "")
      .trim()
      .slice(0, 160);
  results.push({ file, failed, seconds, status: result.status, signal: result.signal, summary });
  console.log(`${failed ? "✖" : "✔"} ${file.padEnd(52)} ${seconds.padStart(6)}s  ${failed ? `exit ${result.status ?? result.signal}` : "ok"}  ${summary.trim()}`);
  if (failed) {
    const tail = `${result.stdout || ""}\n${result.stderr || ""}`.trim().split("\n").slice(-12).join("\n");
    console.log(tail.replace(/^/gm, "    "));
    // Also as an annotation: a report-only job's log is one click away, its
    // annotation is on the run page — and it is the only part a script can read.
    // The lines that name a failed check come first; the tail is the context.
    if (process.env.GITHUB_ACTIONS === "true") {
      const escape = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
      const notable = `${result.stdout || ""}\n${result.stderr || ""}`
        .split("\n")
        .filter((line) => /❌|✖|✗|FAIL|AssertionError|!==|Error:/.test(line))
        .slice(0, 40);
      const message = [`${file} exited with ${result.status ?? result.signal}`, summary, ...notable, "…", ...tail.split("\n")].join("\n");
      console.log(`::error title=Suite failed::${escape(message)}`);
    }
  }
  if (failed && !keepGoing) break;
}

const failed = results.filter((result) => result.failed);
console.log(`\n${results.length - failed.length}/${results.length} suites passed${failed.length ? ` — failed: ${failed.map((r) => r.file).join(", ")}` : ""}`);

// In GitHub Actions a report-only job still passes, so the result has to be
// put where it is read: on the run's summary page.
if (process.env.GITHUB_STEP_SUMMARY) {
  const title = process.env.SUITES_TITLE || "Test suites";
  const rows = results.map(
    (result) => `| ${result.failed ? "✖" : "✔"} | \`${result.file}\` | ${result.seconds}s | ${result.failed ? `exit ${result.status ?? result.signal}` : "ok"} | ${result.summary.replace(/\|/g, "\\|")} |`,
  );
  const summary = [
    `### ${title}`,
    "",
    `${results.length - failed.length} of ${results.length} suites passed.${failed.length ? ` Failing: ${failed.map((r) => `\`${r.file}\``).join(", ")}.` : ""}`,
    "",
    "| | Suite | Time | Exit | Last line |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  try {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch (error) {
    console.error(`could not write the step summary: ${error.message}`);
  }
}

process.exit(failed.length ? 1 : 0);
