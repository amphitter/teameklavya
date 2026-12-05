#!/usr/bin/env node
/**
 * Runs the security-header assertions.
 *
 *   node tests/run-security-headers-tests.js
 *
 * See tests/security-headers.test.js for what is covered and why.
 */
const { execFileSync } = require("child_process");
const path = require("path");
execFileSync(process.execPath, [path.join(__dirname, "security-headers.test.js")], { stdio: "inherit" });
