/**
 * PASSWORD HASHING SELF-TEST — Argon2id with a bcrypt upgrade path.
 *
 *   node tests/password-hash.selftest.js
 *
 * No database. Proves that new hashes are Argon2id, that legacy bcrypt
 * hashes still verify (and ask to be re-hashed), and that nothing throws on
 * malformed input.
 */
const assert = require("assert");
const bcrypt = require("bcryptjs");
const {
  hashPassword,
  verifyPassword,
  burnVerificationTime,
  isArgon2,
  isBcrypt,
  ARGON2_OPTIONS,
} = require("../utils/password");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${err && err.message ? err.message : err}`);
  }
}

(async () => {
  console.log("\n═══ Password hashing ═══\n");

  await test("a new hash is Argon2id with the configured cost", async () => {
    const hash = await hashPassword("Correct Horse Battery Staple");
    assert.ok(hash.startsWith("$argon2id$"), `not argon2id: ${hash.slice(0, 16)}`);
    assert.ok(hash.includes(`m=${ARGON2_OPTIONS.memoryCost}`), "memory cost recorded");
    assert.ok(hash.includes(`t=${ARGON2_OPTIONS.timeCost}`), "time cost recorded");
    assert.ok(isArgon2(hash) && !isBcrypt(hash));
  });

  await test("the right password verifies and the wrong one does not", async () => {
    const hash = await hashPassword("s3cret-Passw0rd");
    assert.deepStrictEqual(await verifyPassword(hash, "s3cret-Passw0rd"), { valid: true, needsRehash: false });
    assert.deepStrictEqual(await verifyPassword(hash, "s3cret-Passw0rd "), { valid: false, needsRehash: false });
    assert.deepStrictEqual(await verifyPassword(hash, ""), { valid: false, needsRehash: false });
  });

  await test("two hashes of one password differ (per-hash salt)", async () => {
    const a = await hashPassword("same-password");
    const b = await hashPassword("same-password");
    assert.notStrictEqual(a, b);
    assert.strictEqual((await verifyPassword(a, "same-password")).valid, true);
    assert.strictEqual((await verifyPassword(b, "same-password")).valid, true);
  });

  await test("a legacy bcrypt hash still verifies and asks for a re-hash", async () => {
    const legacy = await bcrypt.hash("old-password", 10);
    assert.deepStrictEqual(await verifyPassword(legacy, "old-password"), { valid: true, needsRehash: true });
    assert.deepStrictEqual(await verifyPassword(legacy, "wrong"), { valid: false, needsRehash: true });
  });

  await test("malformed, empty and non-string input fails closed without throwing", async () => {
    for (const hash of [null, undefined, "", 42, {}, "not-a-hash", "$argon2id$truncated", "$2b$xx$short"]) {
      const result = await verifyPassword(hash, "anything");
      assert.strictEqual(result.valid, false, `accepted ${JSON.stringify(hash)}`);
    }
    assert.strictEqual((await verifyPassword(await hashPassword("x"), null)).valid, false);
    await assert.rejects(() => hashPassword(""), /non-empty/);
    await assert.rejects(() => hashPassword(undefined), /non-empty/);
  });

  await test("a bcrypt hash is never mistaken for argon2 and vice versa", async () => {
    const argon = await hashPassword("pw");
    const bcryptHash = await bcrypt.hash("pw", 10);
    assert.strictEqual(isBcrypt(argon), false);
    assert.strictEqual(isArgon2(bcryptHash), false);
    assert.strictEqual(isBcrypt("$2y$10$abcdefghijklmnopqrstuv"), true);
  });

  await test("burnVerificationTime costs about as much as a real check", async () => {
    const hash = await hashPassword("timing");
    const time = async (fn) => {
      const start = process.hrtime.bigint();
      await fn();
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    await burnVerificationTime("warm-up"); // builds the dummy hash once
    const real = await time(() => verifyPassword(hash, "timing"));
    const burn = await time(() => burnVerificationTime("timing"));
    assert.ok(burn > real * 0.4 && burn < real * 2.5, `burn ${burn.toFixed(1)} ms vs real ${real.toFixed(1)} ms`);
  });

  console.log(`\n  PASSWORD HASHING: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("password selftest crashed:", err);
  process.exit(1);
});
