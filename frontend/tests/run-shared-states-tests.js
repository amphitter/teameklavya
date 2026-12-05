#!/usr/bin/env node
/**
 * Runs the shared-states assertions (toast entry point, recently viewed).
 *
 *   node tests/run-shared-states-tests.js
 *
 * See tests/shared-states.test.js for why these assertions exist.
 */
const { execFileSync } = require("child_process");
const path = require("path");
execFileSync(process.execPath, [path.join(__dirname, "shared-states.test.js")], { stdio: "inherit" });
