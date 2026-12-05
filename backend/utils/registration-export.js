/**
 * Registration CSV export — column catalogue, selection and row mapping.
 * ────────────────────────────────────────────────────────────────────────
 * Pure functions: no database, no HTTP. The controller supplies the event,
 * the stored answer labels and (per row) the ticket, so all of this can be
 * unit-tested without MongoDB.
 *
 * Why a catalogue at all: the export used to be a fixed list of columns plus
 * the event's current custom questions. An admin could not choose what to
 * share, and anything the participant actually filled in that was not a
 * current custom question (the built-in fields, a question later removed from
 * the form) never reached the file.
 */

const ANSWER_PREFIX = "answer:";

/** Fields every registration form asks for, whatever the event adds. */
const BASE_FORM_LABELS = ["Full Name", "Email"];

/** Extra fields the form asks for when the event requires them. */
const PROFILE_FORM_LABELS = {
  institution: "Institution/Organization",
  course: "Course/Program",
  year: "Academic Year",
};

/** Columns that come from the registration, the user or the ticket. */
const FIXED_COLUMNS = [
  { key: "registeredAt", label: "Registration Date", group: "registration", default: true },
  { key: "name", label: "Name", group: "participant", default: true },
  { key: "email", label: "Email", group: "participant", default: true },
  { key: "status", label: "Status", group: "registration", default: true },
  { key: "institution", label: "Institution", group: "profile", default: true },
  { key: "course", label: "Course", group: "profile", default: true },
  { key: "year", label: "Year", group: "profile", default: true },
  { key: "source", label: "Source", group: "registration", default: false },
  { key: "ticketStatus", label: "Ticket Status", group: "ticket", default: false },
  { key: "checkedIn", label: "Checked In", group: "ticket", default: false },
  { key: "checkInTime", label: "Check-in Time", group: "ticket", default: false },
];

const answerKey = (label) => `${ANSWER_PREFIX}${label}`;
const answerLabel = (key) => key.slice(ANSWER_PREFIX.length);

/**
 * Every column an admin may export for this event, in export order.
 *
 * @param {object} event                 event document (or plain object)
 * @param {string[]} [storedAnswerLabels] distinct `answers.fieldLabel` values
 *        actually saved for the event — a question removed from the form after
 *        people answered it is still part of "the form they filled".
 * @returns {{key: string, label: string, group: string, default: boolean}[]}
 */
function buildExportColumns(event, storedAnswerLabels = []) {
  const formLabels = (event?.registrationForm || []).map((f) => f?.label).filter(Boolean);
  const required = event?.requiredProfileFields || {};
  const baseLabels = [
    ...BASE_FORM_LABELS,
    ...Object.entries(PROFILE_FORM_LABELS)
      .filter(([field]) => required[field])
      .map(([, label]) => label),
  ];
  const base = new Set(baseLabels);
  const form = new Set(formLabels);

  const seen = new Set();
  const answers = [];
  for (const label of [...formLabels, ...baseLabels, ...storedAnswerLabels]) {
    if (typeof label !== "string" || !label || seen.has(label)) continue;
    seen.add(label);
    answers.push({
      key: answerKey(label),
      label,
      group: "form",
      /* A question the event asks — and an answer that is still stored for a
         question since removed — is on by default: nothing a participant
         filled in disappears because the form was edited later. The built-in
         fields duplicate Name / Email / Institution…, so they are opt-in —
         unless the event's own form happens to use that label, in which case
         it was a default column before and stays one. */
      default: form.has(label) || !base.has(label),
    });
  }

  return [...FIXED_COLUMNS, ...answers];
}

/** Keys of the default selection — the export as it has always been. */
function defaultColumnKeys(columns) {
  return columns.filter((c) => c.default).map((c) => c.key);
}

/**
 * Resolve requested keys against the catalogue, keeping catalogue order.
 *
 * `requested === null` means "no choice made" and yields the defaults.
 * Unknown keys are dropped rather than rejected: a question can be deleted
 * between the options request and the download, and that must not fail the
 * whole export.
 */
function selectColumns(columns, requested) {
  if (requested === null || requested === undefined) return columns.filter((c) => c.default);
  const wanted = new Set(requested);
  return columns.filter((c) => wanted.has(c.key));
}

/**
 * Normalise the `columns` query parameter (repeatable) into unique keys.
 * Returns null when the parameter is absent — i.e. the caller wants defaults.
 */
function parseRequestedColumns(raw) {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const keys = list.map((v) => String(v ?? "").trim()).filter(Boolean);
  return [...new Set(keys)];
}

function cell(key, response, user, answers, ticket) {
  switch (key) {
    case "registeredAt":
      return response.createdAt ? new Date(response.createdAt).toLocaleDateString() : "";
    case "name":
      return `${user.firstName || ""} ${user.lastName || ""}`.trim();
    case "email":
      return user.email || "";
    case "status":
      return response.status || "";
    case "institution":
      return user.profile?.institution || "N/A";
    case "course":
      return user.profile?.course || "N/A";
    case "year":
      return user.profile?.year || "N/A";
    case "source":
      return response.source || "";
    case "ticketStatus":
      return ticket?.status || "No ticket";
    case "checkedIn":
      return ticket ? (ticket.checkedIn ? "Yes" : "No") : "No ticket";
    case "checkInTime":
      return ticket?.checkInTime ? new Date(ticket.checkInTime).toLocaleString() : "";
    default:
      if (key.startsWith(ANSWER_PREFIX)) {
        const value = answers.get(answerLabel(key));
        // A multi-select answer is an array; a plain list reads better than JSON.
        if (Array.isArray(value)) return value.join(", ");
        return value ?? "";
      }
      return "";
  }
}

/**
 * One row of cells in the order of `selected`.
 *
 * @param {object[]} selected   columns from selectColumns()
 * @param {object} response     RegistrationResponse (userId populated)
 * @param {object|null} ticket  the user's ticket for this event, if any
 */
function toRow(selected, response, ticket = null) {
  const user = response?.userId && typeof response.userId === "object" ? response.userId : {};
  const answers = new Map((response?.answers || []).map((a) => [a.fieldLabel, a.value]));
  return selected.map((column) => cell(column.key, response || {}, user, answers, ticket));
}

module.exports = {
  ANSWER_PREFIX,
  FIXED_COLUMNS,
  buildExportColumns,
  defaultColumnKeys,
  selectColumns,
  parseRequestedColumns,
  toRow,
};
