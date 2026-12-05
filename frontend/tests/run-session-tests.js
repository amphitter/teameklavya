#!/usr/bin/env node
/**
 * Runs the client session assertions.
 *
 *   node tests/run-session-tests.js
 *
 * See tests/session.test.js for what is covered and why.
 */
const { execFileSync } = require("child_process");
const path = require("path");
execFileSync(process.execPath, [path.join(__dirname, "session.test.js")], { stdio: "inherit" });
