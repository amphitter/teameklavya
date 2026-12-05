/**
 * EMAIL SMTP SELF-TEST — the real email service against a local fake SMTP server.
 *
 *   node tests/email-smtp.selftest.js
 *
 * No database, no network, no credentials: the script starts a minimal SMTP
 * server on 127.0.0.1 and points the service at it. It proves that
 *
 *   1. the SMTP fallback path still delivers after the nodemailer 7 → 10
 *      upgrade (envelope, headers and body arrive intact), and
 *   2. a display name crafted to look like extra recipients does not add any
 *      recipient to the envelope (the address-parser advisories fixed in
 *      nodemailer 10.1.4).
 */
process.env.NODE_ENV = "test";
delete process.env.RESEND_API_KEY;

const net = require("net");
const assert = require("assert");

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

/** A tiny SMTP server: enough of the protocol for one message. */
function startFakeSmtp() {
  const sessions = [];
  const server = net.createServer((socket) => {
    const session = { commands: [], mailFrom: [], rcptTo: [], data: "" };
    sessions.push(session);
    let inData = false;
    let buffer = "";
    const reply = (line) => socket.write(`${line}\r\n`);
    reply("220 fake.smtp ESMTP ready");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            reply("250 2.0.0 Ok: queued as FAKE1");
          } else {
            session.data += `${line}\n`;
          }
          continue;
        }
        session.commands.push(line);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) reply("250-fake.smtp\r\n250 AUTH PLAIN LOGIN");
        else if (upper.startsWith("HELO")) reply("250 fake.smtp");
        else if (upper.startsWith("AUTH")) reply("235 2.7.0 Authentication successful");
        else if (upper.startsWith("MAIL FROM")) {
          session.mailFrom.push(line.slice(10).trim());
          reply("250 2.1.0 Ok");
        } else if (upper.startsWith("RCPT TO")) {
          session.rcptTo.push(line.slice(8).trim());
          reply("250 2.1.5 Ok");
        } else if (upper.startsWith("DATA")) {
          inData = true;
          reply("354 End data with <CR><LF>.<CR><LF>");
        } else if (upper.startsWith("QUIT")) {
          reply("221 2.0.0 Bye");
          socket.end();
        } else if (upper.startsWith("RSET")) reply("250 2.0.0 Ok");
        else reply("250 2.0.0 Ok");
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, sessions }));
  });
}

(async () => {
  console.log("\n═══ Email service over SMTP ═══\n");
  const { server, port, sessions } = await startFakeSmtp();
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = String(port);
  process.env.SMTP_SECURE = "false";
  process.env.SMTP_USER = "tester";
  process.env.SMTP_PASS = "secret";
  const email = require("../services/email.service");

  await test("delivers through the SMTP fallback when Resend is not configured", async () => {
    const result = await email.send({
      to: "ada@example.com",
      subject: "Your ticket",
      html: "<p>Hello <b>Ada</b></p>",
    });
    assert.strictEqual(result.provider, "smtp");
    assert.ok(result.messageId, "a message id is returned");
    const session = sessions[sessions.length - 1];
    assert.deepStrictEqual(session.rcptTo, ["<ada@example.com>"]);
    assert.match(session.data, /Subject: Your ticket/);
    assert.match(session.data, /Hello/);
  });

  await test("a display name that imitates extra recipients adds none", async () => {
    const hostile = '"Ada > <evil@attacker.test>; " <ada@example.com>';
    await email.send({ to: hostile, subject: "Probe", html: "<p>x</p>" });
    const session = sessions[sessions.length - 1];
    assert.strictEqual(session.rcptTo.length, 1, `envelope had ${session.rcptTo.length} recipients: ${session.rcptTo}`);
    assert.strictEqual(session.rcptTo[0], "<ada@example.com>");
    assert.ok(!session.rcptTo.some((r) => r.includes("attacker.test")), "no attacker recipient");
  });

  await test("several real recipients are all delivered", async () => {
    await email.send({ to: ["ada@example.com", "grace@example.com"], subject: "Bulk", html: "<p>x</p>" });
    const session = sessions[sessions.length - 1];
    assert.deepStrictEqual(session.rcptTo.sort(), ["<ada@example.com>", "<grace@example.com>"]);
  });

  await test("the service refuses to send without a subject or body", async () => {
    await assert.rejects(() => email.send({ to: "ada@example.com", subject: "", html: "<p>x</p>" }));
  });

  server.close();
  console.log(`\n  EMAIL SMTP: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("email-smtp selftest crashed:", err);
  process.exit(1);
});
