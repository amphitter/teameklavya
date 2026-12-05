"use strict";
/**
 * An in-memory stand-in for a Mongoose model.
 *
 *   const { installMemoryModels } = require("./helpers/memory-model");
 *   const db = installMemoryModels();
 *   db.models.User.__seed([{ _id: "…", email: "a@example.com" }]);
 *
 * Why this exists. Object-level authorization ("can THIS user touch THAT
 * record?") is decided by queries: a filter that includes the caller, or a
 * record that is loaded and then compared. Testing it needs a database, and a
 * database is the one thing the no-database suites cannot have. A hand-written
 * double per controller does not scale — there are 48 models — and a double
 * that returns a canned answer proves only that the test knows the answer.
 *
 * So this builds a real, small store from each model's own schema: the same
 * module the application loads, with its query methods backed by an array. The
 * filters are evaluated for what they are, which is the only way a test can
 * fail when a query stops being scoped to the caller.
 *
 * Supported: find / findOne / findById / findByIdAndUpdate / findOneAndUpdate /
 * updateOne / updateMany / deleteOne / deleteMany / countDocuments / exists /
 * distinct / create / insertMany, with select, sort, skip, limit, lean,
 * populate and await; documents have save(), toObject() and populate().
 * Filters: equality, dotted paths (through arrays), $eq $ne $in $nin $gt $gte
 * $lt $lte $exists $not $regex $options $all $size $elemMatch, and top-level
 * $or $and $nor. Updates: $set $unset $inc $push $addToSet $pull.
 *
 * Not supported, on purpose: aggregation pipelines, transactions, sessions,
 * $expr, $where, mapReduce, bulkWrite, change streams. A query that uses one
 * throws with its name, so a test can never pass because a pipeline silently
 * returned nothing.
 */
const fs = require("fs");
const path = require("path");
const Module = require("module");
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Types;
const isObjectId = (value) => value instanceof ObjectId;
const isPlain = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !isObjectId(value) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp);
const idOf = (value) => (value && typeof value === "object" && value._id !== undefined ? value._id : value);

function clone(value) {
  if (isObjectId(value) || value instanceof Date || value instanceof RegExp) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = clone(item);
    return out;
  }
  return value;
}

function castError(value, pathName = "_id") {
  const error = new Error(`Cast to ObjectId failed for value "${String(value)}" at path "${pathName}"`);
  error.name = "CastError";
  error.path = pathName;
  error.value = value;
  return error;
}

/** 0 / -1 / 1, with ids, dates and strings compared the way MongoDB does. */
function compare(left, right) {
  const a = idOf(left);
  const b = idOf(right);
  if (a instanceof Date || b instanceof Date) return Math.sign(new Date(a).getTime() - new Date(b).getTime());
  if (typeof a === "number" && typeof b === "number") return Math.sign(a - b);
  if (typeof a === "string" && typeof b === "string") return Math.sign(a.localeCompare(b));
  return Math.sign(String(a).localeCompare(String(b)));
}

const equals = (left, right) => {
  const a = idOf(left);
  const b = idOf(right);
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (isObjectId(a) || isObjectId(b) || (typeof a === "string" && typeof b === "string")) {
    return String(a) === String(b);
  }
  return a === b;
};

/** The value at a dotted path, arrays kept as arrays. */
function valueAt(doc, dotted) {
  let current = doc;
  for (const segment of dotted.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const next = [];
      for (const item of current) {
        if (item !== null && typeof item === "object" && segment in item) next.push(item[segment]);
      }
      current = next;
    } else if (typeof current === "object" && segment in current) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Every value found at a dotted path, descending through arrays. */
function valuesAt(doc, dotted) {
  let current = [doc];
  for (const segment of dotted.split(".")) {
    const next = [];
    for (const value of current) {
      if (value === null || value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== null && typeof item === "object" && segment in item) next.push(item[segment]);
        }
      } else if (typeof value === "object" && segment in value) {
        next.push(value[segment]);
      }
    }
    current = next;
    if (!current.length) break;
  }
  return current;
}

function matchesCondition(value, condition) {
  if (condition instanceof RegExp) return typeof value === "string" && condition.test(value);
  if (isPlain(condition)) {
    const operators = Object.keys(condition);
    if (operators.length && operators.every((key) => key.startsWith("$"))) {
      return operators.every((operator) => {
        const argument = condition[operator];
        switch (operator) {
          case "$eq":
            return matchesCondition(value, argument);
          case "$ne":
            return !matchesCondition(value, argument);
          case "$in":
            return argument.some((item) => matchesCondition(value, item));
          case "$nin":
            return !argument.some((item) => matchesCondition(value, item));
          case "$gt":
            return value !== undefined && value !== null && compare(value, argument) > 0;
          case "$gte":
            return value !== undefined && value !== null && compare(value, argument) >= 0;
          case "$lt":
            return value !== undefined && value !== null && compare(value, argument) < 0;
          case "$lte":
            return value !== undefined && value !== null && compare(value, argument) <= 0;
          case "$exists":
            return (value !== undefined) === Boolean(argument);
          case "$not":
            return !matchesCondition(value, argument);
          case "$regex":
            return typeof value === "string" && new RegExp(argument, condition.$options || "").test(value);
          case "$options":
            return true;
          case "$all":
            return Array.isArray(value) && argument.every((item) => value.some((entry) => matchesCondition(entry, item)));
          case "$size":
            return Array.isArray(value) && value.length === argument;
          case "$elemMatch":
            return Array.isArray(value) && value.some((entry) => matches(entry, argument));
          default:
            throw new Error(`memory-model: unsupported query operator ${operator}`);
        }
      });
    }
  }
  if (Array.isArray(value)) return value.some((entry) => matchesCondition(entry, condition));
  return equals(value, condition);
}

function matches(doc, filter) {
  if (!filter) return true;
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") return condition.some((clause) => matches(doc, clause));
    if (key === "$and") return condition.every((clause) => matches(doc, clause));
    if (key === "$nor") return !condition.some((clause) => matches(doc, clause));
    if (key === "$not") return !matches(doc, condition);
    if (key.startsWith("$")) throw new Error(`memory-model: unsupported top-level operator ${key}`);
    const values = valuesAt(doc, key);
    if (!values.length) return matchesCondition(undefined, condition);
    return values.some((value) => matchesCondition(value, condition));
  });
}

function applyUpdate(doc, update) {
  if (!isPlain(update)) throw new Error("memory-model: an update must be an object");
  const operators = Object.keys(update);
  const hasOperators = operators.some((key) => key.startsWith("$"));
  if (!hasOperators) {
    for (const [key, value] of Object.entries(update)) {
      if (key !== "_id") doc[key] = clone(value);
    }
    return doc;
  }
  for (const [operator, argument] of Object.entries(update)) {
    switch (operator) {
      case "$set":
        for (const [key, value] of Object.entries(argument)) doc[key] = clone(value);
        break;
      case "$unset":
        for (const key of Object.keys(argument)) delete doc[key];
        break;
      case "$inc":
        for (const [key, value] of Object.entries(argument)) doc[key] = (doc[key] || 0) + value;
        break;
      case "$push":
        for (const [key, value] of Object.entries(argument)) {
          const items = isPlain(value) && Array.isArray(value.$each) ? value.$each : [value];
          if (!Array.isArray(doc[key])) doc[key] = [];
          doc[key].push(...items.map(clone));
        }
        break;
      case "$addToSet":
        for (const [key, value] of Object.entries(argument)) {
          const items = isPlain(value) && Array.isArray(value.$each) ? value.$each : [value];
          if (!Array.isArray(doc[key])) doc[key] = [];
          for (const item of items) if (!doc[key].some((entry) => equals(entry, item))) doc[key].push(clone(item));
        }
        break;
      case "$pull":
        for (const [key, value] of Object.entries(argument)) {
          if (Array.isArray(doc[key])) doc[key] = doc[key].filter((entry) => !matchesCondition(entry, value));
        }
        break;
      default:
        throw new Error(`memory-model: unsupported update operator ${operator}`);
    }
  }
  return doc;
}

function setPath(target, dotted, value) {
  const segments = dotted.split(".");
  let current = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (!isPlain(current[segments[index]])) current[segments[index]] = {};
    current = current[segments[index]];
  }
  current[segments[segments.length - 1]] = value;
}

function deletePath(target, dotted) {
  const segments = dotted.split(".");
  let current = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (!isPlain(current[segments[index]])) return;
    current = current[segments[index]];
  }
  delete current[segments[segments.length - 1]];
}

function project(doc, select) {
  if (!select) return doc;
  let fields;
  if (typeof select === "string") {
    fields = select.split(/\s+/).filter(Boolean);
  } else if (isPlain(select)) {
    fields = Object.entries(select).map(([key, value]) => (value ? key : `-${key}`));
  } else {
    return doc;
  }
  // "-field" hides, "+field" reveals one the schema keeps hidden by default
  // (select: false — the answer key), a bare name includes. Only bare names
  // make it an inclusion list.
  const include = fields.filter((field) => !field.startsWith("-") && !field.startsWith("+"));
  const exclude = fields.filter((field) => field.startsWith("-")).map((field) => field.slice(1));
  const reveal = fields.filter((field) => field.startsWith("+")).map((field) => field.slice(1));
  if (include.length) {
    const out = {};
    for (const field of [...include, ...reveal]) {
      if (field === "_id") continue;
      const value = valueAt(doc, field);
      // "mfa.enabled" must come back as { mfa: { enabled } }, not as a key
      // with a dot in it — that is how the caller reads it.
      if (value !== undefined) setPath(out, field, value);
    }
    if (!exclude.includes("_id")) out._id = doc._id;
    return out;
  }
  const out = clone(doc);
  for (const field of exclude) deletePath(out, field);
  return out;
}

function referencesOf(schema) {
  const refs = {};
  for (const [pathName, schemaType] of Object.entries(schema.paths || {})) {
    const options = schemaType.options || {};
    const caster = schemaType.caster && schemaType.caster.options;
    const arrayType = Array.isArray(options.type) ? options.type[0] : null;
    const ref = options.ref || (caster && caster.ref) || (arrayType && arrayType.ref);
    if (typeof ref === "string") refs[pathName] = ref;
  }
  return refs;
}

class Query {
  constructor(model, run) {
    this.model = model;
    this._run = run;
    this._sort = null;
    this._skip = 0;
    this._limit = null;
    this._select = null;
    this._populate = [];
    this._lean = false;
  }
  select(fields) {
    this._select = fields;
    return this;
  }
  sort(spec) {
    this._sort = spec;
    return this;
  }
  skip(count) {
    this._skip = Number(count) || 0;
    return this;
  }
  limit(count) {
    this._limit = count === null || count === undefined ? null : Number(count);
    return this;
  }
  lean() {
    this._lean = true;
    return this;
  }
  populate(...args) {
    for (const arg of args) {
      if (typeof arg === "string") this._populate.push({ path: arg });
      else if (isPlain(arg) && arg.path) this._populate.push(arg);
    }
    return this;
  }
  session() {
    return this;
  }
  hint() {
    return this;
  }
  maxTimeMS() {
    return this;
  }
  exec() {
    return Promise.resolve().then(() => this._run(this));
  }
  then(onFulfilled, onRejected) {
    return this.exec().then(onFulfilled, onRejected);
  }
  catch(onRejected) {
    return this.exec().catch(onRejected);
  }
  finally(onFinally) {
    return this.exec().finally(onFinally);
  }
}

function createMemoryModel(realModel, registry) {
  const store = [];
  const refs = referencesOf(realModel.schema);

  function decorate(data) {
    const doc = clone(data);
    if (doc._id === undefined || doc._id === null) doc._id = new ObjectId();
    else if (!isObjectId(doc._id)) {
      if (!ObjectId.isValid(String(doc._id))) throw castError(doc._id);
      doc._id = new ObjectId(String(doc._id));
    }
    Object.defineProperties(doc, {
      save: {
        value: async function save() {
          const index = store.findIndex((entry) => equals(entry._id, doc._id));
          const persisted = clone(doc);
          if (index >= 0) store[index] = persisted;
          else store.push(persisted);
          return doc;
        },
        enumerable: false,
      },
      toObject: { value: () => clone(doc), enumerable: false },
      toJSON: { value: () => clone(doc), enumerable: false },
      isSelected: { value: (field) => Object.prototype.hasOwnProperty.call(doc, field), enumerable: false },
      populate: {
        value: async function populate(...args) {
          applyPopulate([doc], normalizePopulate(args));
          return doc;
        },
        enumerable: false,
      },
    });
    return doc;
  }

  function normalizePopulate(args) {
    const out = [];
    for (const arg of args) {
      if (typeof arg === "string") out.push({ path: arg });
      else if (isPlain(arg) && arg.path) out.push(arg);
    }
    return out;
  }

  function applyPopulate(docs, populates) {
    for (const { path: pathName, select, match } of populates) {
      const modelName = refs[pathName];
      const target = modelName && registry.get(modelName);
      if (!target) continue;
      for (const doc of docs) {
        const value = doc[pathName];
        if (value === undefined || value === null) continue;
        const resolveOne = (id) => {
          const found = target.__store.find((entry) => equals(entry._id, idOf(id)));
          if (!found) return null;
          if (match && !matches(found, match)) return null;
          return project(clone(found), select);
        };
        doc[pathName] = Array.isArray(value) ? value.map(resolveOne).filter(Boolean) : resolveOne(value);
      }
    }
  }

  function toId(value, pathName) {
    const id = idOf(value);
    if (id === undefined || id === null) return null;
    if (isObjectId(id)) return id;
    if (!ObjectId.isValid(String(id))) throw castError(id, pathName);
    return new ObjectId(String(id));
  }

  function sortDocs(docs, spec) {
    if (!spec) return docs;
    const fields =
      typeof spec === "string"
        ? spec.split(/\s+/).filter(Boolean).map((field) => (field.startsWith("-") ? [field.slice(1), -1] : [field, 1]))
        : Object.entries(spec);
    return [...docs].sort((left, right) => {
      for (const [field, direction] of fields) {
        const a = valuesAt(left, field)[0];
        const b = valuesAt(right, field)[0];
        if (a === undefined && b === undefined) continue;
        if (a === undefined) return 1; // MongoDB sorts missing values last for ascending
        if (b === undefined) return -1;
        const order = compare(a, b);
        if (order !== 0) return order * (Number(direction) < 0 ? -1 : 1);
      }
      return 0;
    });
  }

  function finish(query, docs) {
    let result = sortDocs(docs, query._sort);
    if (query._skip) result = result.slice(query._skip);
    if (query._limit !== null) result = result.slice(0, query._limit);
    const materialized = result.map((entry) => (query._lean ? clone(entry) : decorate(entry)));
    applyPopulate(materialized, query._populate);
    if (!query._select) return materialized;
    return materialized.map((doc) => {
      const projected = project(doc, query._select);
      if (query._lean) return projected;
      // A document keeps its methods: project in place, so `doc.save()` still
      // exists after `.select("+correctAnswer")`.
      for (const key of Object.keys(doc)) if (!(key in projected)) delete doc[key];
      for (const [key, value] of Object.entries(projected)) doc[key] = value;
      return doc;
    });
  }

  const model = function MemoryModel(data) {
    return decorate(data || {});
  };
  Object.defineProperty(model, "name", { value: realModel.modelName, configurable: true });
  model.modelName = realModel.modelName;
  model.schema = realModel.schema;
  model.__store = store;
  model.__reset = () => {
    store.length = 0;
  };
  model.__seed = (docs) => {
    const list = Array.isArray(docs) ? docs : [docs];
    return list.map((data) => {
      const doc = decorate(data);
      const index = store.findIndex((entry) => equals(entry._id, doc._id));
      if (index >= 0) store[index] = clone(doc);
      else store.push(clone(doc));
      return doc;
    });
  };
  model.__all = () => store.map(clone);

  model.find = (filter = {}) => new Query(model, (query) => finish(query, store.filter((doc) => matches(doc, filter))));
  model.findOne = (filter = {}) =>
    new Query(model, (query) => finish({ ...query, _limit: 1 }, store.filter((doc) => matches(doc, filter)))[0] || null);
  model.findById = (id) =>
    new Query(model, (query) => finish(query, store.filter((doc) => equals(doc._id, toId(id, "_id"))))[0] || null);
  model.countDocuments = (filter = {}) => new Query(model, () => store.filter((doc) => matches(doc, filter)).length);
  model.estimatedDocumentCount = () => new Query(model, () => store.length);
  model.exists = (filter = {}) => new Query(model, () => store.find((doc) => matches(doc, filter))?._id || null);
  model.distinct = (field, filter = {}) =>
    new Query(model, () => {
      const seen = new Map();
      for (const doc of store.filter((entry) => matches(entry, filter))) {
        for (const value of valuesAt(doc, field)) {
          const key = String(idOf(value));
          if (!seen.has(key)) seen.set(key, value);
        }
      }
      return [...seen.values()];
    });

  model.create = async (data) => {
    const list = Array.isArray(data) ? data : [data];
    const docs = list.map((entry) => decorate(entry));
    for (const doc of docs) store.push(clone(doc));
    return Array.isArray(data) ? docs : docs[0];
  };
  model.insertMany = async (docs) => model.create(docs);

  const updateOne = (filter, update, options = {}) => {
    const targets = store.filter((doc) => matches(doc, filter));
    if (!targets.length && options.upsert) {
      const created = decorate({ ...(isPlain(filter) ? filter : {}), ...(isPlain(update) && !Object.keys(update).some((k) => k.startsWith("$")) ? update : update.$set || {}) });
      store.push(clone(created));
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: created._id };
    }
    for (const doc of targets) applyUpdate(doc, update);
    return { acknowledged: true, matchedCount: targets.length, modifiedCount: targets.length };
  };
  model.updateOne = (filter, update, options) => new Query(model, () => updateOne(filter, update, options));
  model.updateMany = (filter, update, options) => new Query(model, () => updateOne(filter, update, options));
  model.findOneAndUpdate = (filter, update, options = {}) =>
    new Query(model, (query) => {
      const target = store.find((doc) => matches(doc, filter));
      if (!target) return null;
      const before = clone(target);
      applyUpdate(target, update);
      return options.new === false ? before : clone(target);
    });
  model.findByIdAndUpdate = (id, update, options = {}) =>
    new Query(model, () => {
      const target = store.find((doc) => equals(doc._id, toId(id, "_id")));
      if (!target) return null;
      const before = clone(target);
      applyUpdate(target, update);
      return options.new === false ? before : clone(target);
    });
  model.findOneAndDelete = (filter = {}) =>
    new Query(model, () => {
      const index = store.findIndex((doc) => matches(doc, filter));
      if (index < 0) return null;
      return store.splice(index, 1)[0];
    });
  model.findByIdAndDelete = (id) =>
    new Query(model, () => {
      const index = store.findIndex((doc) => equals(doc._id, toId(id, "_id")));
      if (index < 0) return null;
      return store.splice(index, 1)[0];
    });
  model.deleteOne = (filter = {}) =>
    new Query(model, () => {
      const index = store.findIndex((doc) => matches(doc, filter));
      if (index < 0) return { acknowledged: true, deletedCount: 0 };
      store.splice(index, 1);
      return { acknowledged: true, deletedCount: 1 };
    });
  model.deleteMany = (filter = {}) =>
    new Query(model, () => {
      const before = store.length;
      for (let index = store.length - 1; index >= 0; index -= 1) {
        if (matches(store[index], filter)) store.splice(index, 1);
      }
      return { acknowledged: true, deletedCount: before - store.length };
    });

  const unsupported = (name) => () => {
    throw new Error(`memory-model: ${realModel.modelName}.${name}() is not supported — use a real database for this test`);
  };
  model.aggregate = unsupported("aggregate");
  model.bulkWrite = unsupported("bulkWrite");
  model.watch = unsupported("watch");
  model.startSession = unsupported("startSession");
  model.syncIndexes = async () => undefined;
  model.createIndexes = async () => undefined;

  return model;
}

/**
 * Replace every model in backend/models with an in-memory one, and every
 * service that is not listed in `realServices` with a no-op, for every module
 * required from now on.
 *
 *   realServices  — services that are pure policy and must be the real code
 *   serviceStubs  — { "<file name>": object } for services a test needs to see
 *                   (an email outbox, a session table)
 */
function installMemoryModels({ realServices = [], serviceStubs = {}, modelsDir, servicesDir } = {}) {
  const root = path.resolve(__dirname, "..", "..");
  const modelsPath = modelsDir || path.join(root, "models");
  const servicesPath = servicesDir || path.join(root, "services");

  const stubs = new Map();
  const registry = new Map();
  const models = {};

  // A model file exports either the model itself (`module.exports = model`)
  // or an object of them (`module.exports = { ContentReport }`).
  const isModel = (value) => Boolean(value && value.modelName && value.schema && typeof value.find === "function");
  const memoryFor = (realModel) => {
    const memory = createMemoryModel(realModel, registry);
    registry.set(realModel.modelName, memory);
    models[realModel.modelName] = memory;
    return memory;
  };
  for (const file of fs.readdirSync(modelsPath)) {
    if (!file.endsWith(".model.js")) continue;
    const resolved = path.join(modelsPath, file);
    const real = require(resolved);
    let stub;
    if (isModel(real)) {
      stub = memoryFor(real);
    } else {
      stub = {};
      for (const [key, value] of Object.entries(real)) stub[key] = isModel(value) ? memoryFor(value) : value;
    }
    stubs.set(resolved, stub);
  }

  const realServiceFiles = new Set(realServices.map((name) => (name.endsWith(".js") ? name : `${name}.service.js`)));
  // A service nobody is testing: every property is a function that resolves to
  // undefined, and so is every property of that — `cache.get(key)`,
  // `TTL.short`, `metrics.increment("x")` all work and do nothing. Never a
  // thenable, so `await service` cannot hang.
  const noop = () => {
    const target = async function stubbedServiceCall() {};
    return new Proxy(target, {
      get(_target, property) {
        if (property === "then") return undefined;
        if (property === Symbol.toPrimitive) return () => "";
        if (typeof property === "symbol") return undefined;
        if (property === "toString" || property === "valueOf") return () => "";
        return noop();
      },
      apply() {
        return Promise.resolve(undefined);
      },
      construct() {
        return noop();
      },
    });
  };
  for (const file of fs.readdirSync(servicesPath)) {
    if (!file.endsWith(".service.js") || realServiceFiles.has(file)) continue;
    const resolved = path.join(servicesPath, file);
    // Accept "email.service.js", "email.service" or "email" as the key.
    const stub =
      serviceStubs[file] || serviceStubs[file.replace(/\.js$/, "")] || serviceStubs[file.replace(/\.service\.js$/, "")];
    stubs.set(resolved, stub || noop(file));
  }

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (stubs.has(resolved)) return stubs.get(resolved);
    return originalLoad.call(this, request, parent, isMain);
  };

  return {
    models,
    registry,
    stubs,
    restore() {
      Module._load = originalLoad;
    },
  };
}

module.exports = { installMemoryModels, createMemoryModel, matches, clone };
