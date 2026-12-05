#!/usr/bin/env node
/**
 * EventHub — registration CSV export options selftest
 * ────────────────────────────────────────────────────
 * Covers the pure column catalogue / selection / row mapping in
 * utils/registration-export.js, plus a static check that the controller and
 * route are wired to it. No database and no HTTP: every function under test
 * takes plain objects.
 *
 * Run: npm run test:registration-export
 */
"use strict";

const fs = require("fs");
const path = require("path");

const {
  buildExportColumns,
  defaultColumnKeys,
  selectColumns,
  parseRequestedColumns,
  toRow,
} = require("../utils/registration-export");
const { csvRow } = require("../utils/csv-stream");

/* ── tiny harness ─────────────────────────────────────────────────────── */

let passed = 0;
let failed = 0;
const failures = [];
let section = "";

function sec(name) {
  section = name;
  console.log(`\n── ${name} ${"─".repeat(Math.max(0, 58 - name.length))}`);
}

function ok(label, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    failures.push(`[${section}] ${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(label, a === e, `expected ${e}, got ${a}`);
}

/* ── fixtures ─────────────────────────────────────────────────────────── */

const event = {
  registrationForm: [
    { label: "T-Shirt Size", type: "dropdown", options: ["S", "M", "L"] },
    { label: "Team name", type: "text" },
  ],
  requiredProfileFields: { institution: true, course: false, year: false },
};

const response = {
  createdAt: "2026-12-01T10:30:00.000Z",
  status: "confirmed",
  source: "web",
  userId: {
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.com",
    profile: { institution: "Analytical Engine College", course: "", year: "2" },
  },
  answers: [
    { fieldLabel: "Full Name", fieldType: "text", value: "Ada L." },
    { fieldLabel: "Email", fieldType: "email", value: "ada@example.com" },
    { fieldLabel: "Institution/Organization", fieldType: "text", value: "Analytical Engine College" },
    { fieldLabel: "T-Shirt Size", fieldType: "dropdown", value: "M" },
    { fieldLabel: "Team name", fieldType: "text", value: "Difference Engines" },
    { fieldLabel: "Tracks", fieldType: "checkbox", value: ["AI", "Robotics"] },
  ],
};

const ticket = { status: "active", checkedIn: true, checkInTime: "2026-12-02T09:15:00.000Z" };

const labelsOf = (cols) => cols.map((c) => c.label);
const keysOf = (cols) => cols.map((c) => c.key);

/* ── tests ────────────────────────────────────────────────────────────── */

sec("Catalogue");

const columns = buildExportColumns(event, ["Tracks", "T-Shirt Size"]);
eq(
  "fixed columns keep their historical order",
  labelsOf(columns.filter((c) => c.group !== "form")),
  [
    "Registration Date",
    "Name",
    "Email",
    "Status",
    "Institution",
    "Course",
    "Year",
    "Source",
    "Ticket Status",
    "Checked In",
    "Check-in Time",
  ]
);
eq(
  "answer columns: custom questions, then built-ins, then stored extras",
  labelsOf(columns.filter((c) => c.group === "form")),
  ["T-Shirt Size", "Team name", "Full Name", "Email", "Institution/Organization", "Tracks"]
);
ok("a label that is both a custom question and stored appears once", labelsOf(columns).filter((l) => l === "T-Shirt Size").length === 1);
ok("every column has a stable key and a group", columns.every((c) => typeof c.key === "string" && c.key && typeof c.group === "string"));

sec("Default selection");

eq(
  "with no choice the export is the file it has always been",
  labelsOf(selectColumns(columns, null)),
  ["Registration Date", "Name", "Email", "Status", "Institution", "Course", "Year", "T-Shirt Size", "Team name", "Tracks"]
);
eq("defaultColumnKeys agrees with selectColumns(null)", defaultColumnKeys(columns), keysOf(selectColumns(columns, null)));
ok(
  "built-in fields are offered but not exported by default (they duplicate Name/Email/Institution)",
  ["Full Name", "Email", "Institution/Organization"].every(
    (label) => columns.find((c) => c.key === `answer:${label}`)?.default === false
  )
);
ok(
  "a custom question that reuses a built-in label is still a default column",
  buildExportColumns({ registrationForm: [{ label: "Full Name", type: "text" }] }).find(
    (c) => c.key === "answer:Full Name"
  )?.default === true
);
ok(
  "ticket and source columns are opt-in",
  ["source", "ticketStatus", "checkedIn", "checkInTime"].every(
    (key) => columns.find((c) => c.key === key)?.default === false
  )
);
ok(
  "a question removed from the form but still stored stays on by default",
  columns.find((c) => c.label === "Tracks")?.default === true
);

sec("Selection");

eq(
  "a chosen subset keeps catalogue order, not request order",
  labelsOf(selectColumns(columns, ["answer:Team name", "email", "checkedIn"])),
  ["Email", "Checked In", "Team name"]
);
eq("unknown keys are dropped", labelsOf(selectColumns(columns, ["nope", "answer:Deleted question"])), []);
eq("an empty selection stays empty", selectColumns(columns, []), []);
ok(
  "a question deleted between the options request and the download does not fail the rest",
  labelsOf(selectColumns(columns, ["name", "answer:Deleted question", "status"])).join("|") === "Name|Status"
);

sec("Query parsing");

eq("absent parameter means defaults", parseRequestedColumns(undefined), null);
eq("a single key", parseRequestedColumns("name"), ["name"]);
eq("repeated parameters", parseRequestedColumns(["name", "email"]), ["name", "email"]);
eq("blanks are dropped and duplicates collapse", parseRequestedColumns(["name", "", "  ", "name", " email "]), ["name", "email"]);
eq("an explicitly empty selection is not the default", parseRequestedColumns(""), []);

sec("Row mapping");

const all = selectColumns(columns, null);
const row = toRow(all, response, null);
eq("a row has exactly one cell per selected column", row.length, all.length);
eq(
  "default row",
  row,
  [
    new Date(response.createdAt).toLocaleDateString(),
    "Ada Lovelace",
    "ada@example.com",
    "confirmed",
    "Analytical Engine College",
    "N/A",
    "2",
    "M",
    "Difference Engines",
    "AI, Robotics",
  ]
);

const ticketCols = selectColumns(columns, ["name", "ticketStatus", "checkedIn", "checkInTime"]);
eq("with a ticket", toRow(ticketCols, response, ticket), [
  "Ada Lovelace",
  "active",
  "Yes",
  new Date(ticket.checkInTime).toLocaleString(),
]);
eq("without a ticket", toRow(ticketCols, response, null), ["Ada Lovelace", "No ticket", "No ticket", ""]);
eq(
  "an unchecked ticket",
  toRow(selectColumns(columns, ["checkedIn"]), response, { status: "pending", checkedIn: false }),
  ["No"]
);

eq(
  "built-in answers are exportable when asked for",
  toRow(selectColumns(columns, ["answer:Full Name", "answer:Institution/Organization"]), response),
  ["Ada L.", "Analytical Engine College"]
);
eq(
  "an unanswered question is an empty cell, not a missing one",
  toRow(selectColumns(columns, ["name", "answer:Team name"]), { ...response, answers: [] }),
  ["Ada Lovelace", ""]
);
eq(
  "a registration whose user was deleted still exports",
  toRow(selectColumns(columns, ["name", "email", "institution", "status"]), { status: "pending", answers: [] }),
  ["", "", "pending", "N/A"]
);
const consentColumns = buildExportColumns({ registrationForm: [{ label: "Consent", type: "checkbox" }] });
eq(
  "a boolean answer reaches the CSV writer as Yes",
  csvRow(toRow(selectColumns(consentColumns, ["answer:Consent"]), { answers: [{ fieldLabel: "Consent", value: true }] })),
  "Yes\r\n"
);

sec("CSV shape");

/** Cells in one CSV line, honouring quotes (a quoted cell may hold commas). */
function countCells(line) {
  let cells = 1;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) cells++;
  }
  return cells;
}
const header = csvRow(labelsOf(all));
const line = csvRow(row);
ok("header and row have the same number of cells", countCells(header) === countCells(line) && countCells(header) === all.length, `${header} / ${line}`);
ok(
  "a formula-looking answer is neutralised by the CSV writer",
  csvRow(toRow(selectColumns(columns, ["answer:Team name"]), { answers: [{ fieldLabel: "Team name", value: "=HYPERLINK(\"x\")" }] })).includes("'=HYPERLINK")
);

sec("Wiring");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const controller = read("controllers/registration.controller.js");
const routes = read("routes/registration.routes.js");
const repository = read("repositories/registration.repository.js");

ok("controller exposes the options endpoint", /exports\.getExportColumns\s*=/.test(controller));
ok("controller builds and applies the selection", controller.includes("buildExportColumns") && controller.includes("selectColumns") && controller.includes("parseRequestedColumns"));
ok("export still streams in bounded batches", controller.includes("streamCsv") && controller.includes("iterateByEvent"));
ok("tickets are fetched per batch, never for the whole event", controller.includes("withTickets") && !/Ticket\.find\(\{\s*eventId\s*\}\)/.test(controller));
ok(
  "the options route is registered and admin-only",
  /\/responses\/:eventId\/export\/columns"?\s*,\s*requireAuth\s*,\s*requireEventManager/.test(routes)
);
ok("the repository exposes the stored answer labels", repository.includes("distinctAnswerLabels") && controller.includes("RegistrationRepository.distinctAnswerLabels"));

/* ── summary ──────────────────────────────────────────────────────────── */

console.log(`\n${"═".repeat(62)}`);
if (failed) {
  console.log(`  REGISTRATION EXPORT: ${passed} passed, ${failed} failed`);
  for (const f of failures) console.log(`   • ${f}`);
  process.exit(1);
}
console.log(`  REGISTRATION EXPORT: ${passed} passed, ${failed} failed`);
console.log("  All registration export checks passed ✅");
console.log("═".repeat(62));
