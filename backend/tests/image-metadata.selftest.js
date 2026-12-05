/**
 * IMAGE METADATA — what is taken out of an upload, and what is refused.
 *
 *   node tests/image-metadata.selftest.js
 *
 * The fixtures are built byte by byte so that every container is known: a
 * JPEG with EXIF, XMP, a comment, an ICC profile and data appended after the
 * end-of-image marker; a PNG with EXIF and text chunks; a WebP whose VP8X
 * header advertises EXIF and XMP; a GIF with a comment and an XMP application
 * extension. Then the real upload path (services/media.service.js + the local
 * storage provider) is driven with one of them.
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const Module = require("module");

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
    const frame = String((err && err.stack) || "").split("\n").find((line) => line.includes("selftest.js"));
    if (frame) console.log(`     ${frame.trim()}`);
  }
}

/* ── fixture builders ───────────────────────────────────────────────────── */
const ascii = (text) => Buffer.from(text, "latin1");
const SECRET = "28.6139N 77.2090E 2024-03-01T09:41:00 iPhone serial C02XY";

const jpegSegment = (marker, payload) => {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
};
const jpegSof = (width, height) => {
  const payload = Buffer.alloc(9);
  payload[0] = 8;
  payload.writeUInt16BE(height, 1);
  payload.writeUInt16BE(width, 3);
  payload[5] = 1;
  payload[6] = 1;
  return jpegSegment(0xc0, payload);
};
const jpegSos = () => jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]));
// Entropy-coded data with a stuffed 0xFF byte and a restart marker in it.
const JPEG_PIXELS = Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]);
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const exifPayload = () => Buffer.concat([ascii("Exif\0\0"), ascii("MM\0*\0\0\0\0"), ascii(`GPS ${SECRET}`)]);
const xmpPayload = () => Buffer.concat([ascii("http://ns.adobe.com/xap/1.0/\0"), ascii(`<x:xmpmeta>${SECRET}</x:xmpmeta>`)]);

const jpeg = (...segments) => Buffer.concat([JPEG_SOI, ...segments, jpegSof(64, 48), jpegSos(), JPEG_PIXELS, JPEG_EOI]);
const JPEG_CLEAN = jpeg(jpegSegment(0xe0, ascii("JFIF\0\1\2\0\0\1\0\1\0\0")));
const JPEG_FULL = Buffer.concat([
  JPEG_SOI,
  jpegSegment(0xe0, ascii("JFIF\0\1\2\0\0\1\0\1\0\0")),
  jpegSegment(0xe1, exifPayload()),
  jpegSegment(0xe1, xmpPayload()),
  jpegSegment(0xe2, ascii("ICC_PROFILE\0\1\1profile-bytes")),
  jpegSegment(0xe2, ascii("MPF\0\0\0\0second-image")),
  jpegSegment(0xed, ascii(`Photoshop ${SECRET}`)),
  jpegSegment(0xee, ascii("Adobe\0\100\0\0\0\0\1")),
  jpegSegment(0xfe, ascii(`comment ${SECRET}`)),
  jpegSegment(0xdb, Buffer.alloc(65, 0x10)), // quantisation table
  jpegSof(64, 48),
  jpegSegment(0xc4, Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])),
  jpegSos(),
  JPEG_PIXELS,
  JPEG_EOI,
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), ascii(`appended archive ${SECRET}`)]),
]);

const pngChunk = (type, data) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, crc]);
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngIhdr = () => {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(40, 0);
  data.writeUInt32BE(30, 4);
  data[8] = 8;
  data[9] = 2;
  return pngChunk("IHDR", data);
};
const PNG_PIXELS = pngChunk("IDAT", zlib.deflateSync(Buffer.alloc(40 * 30 * 3, 0x7f)));
const PNG_CLEAN = Buffer.concat([PNG_SIGNATURE, pngIhdr(), PNG_PIXELS, pngChunk("IEND", Buffer.alloc(0))]);
const PNG_FULL = Buffer.concat([
  PNG_SIGNATURE,
  pngIhdr(),
  pngChunk("eXIf", exifPayload()),
  pngChunk("tEXt", ascii(`Comment\0${SECRET}`)),
  pngChunk("iTXt", ascii(`XML:com.adobe.xmp\0\0\0\0\0${SECRET}`)),
  pngChunk("zTXt", ascii(`Raw profile type exif\0\0${SECRET}`)),
  pngChunk("tIME", Buffer.from([0x07, 0xe8, 0x03, 0x01, 0x09, 0x41, 0x00])),
  pngChunk("iCCP", ascii("Display\0\0profile-bytes")),
  PNG_PIXELS,
  pngChunk("IEND", Buffer.alloc(0)),
  ascii(`appended ${SECRET}`),
]);

const webpChunk = (id, data) => {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, "latin1");
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
};
const webp = (...chunks) => {
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, 4, "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, 4, "latin1");
  return Buffer.concat([header, body]);
};
const VP8X = (flags) => webpChunk("VP8X", Buffer.from([flags, 0, 0, 0, 0x27, 0, 0, 0x1d, 0, 0]));
const WEBP_PIXELS = webpChunk("VP8 ", Buffer.alloc(31, 0x42));
const WEBP_CLEAN = webp(VP8X(0x20), WEBP_PIXELS);
const WEBP_FULL = Buffer.concat([
  webp(
    VP8X(0x20 | 0x10 | 0x08 | 0x04), // ICC | alpha | EXIF | XMP
    WEBP_PIXELS,
    webpChunk("ICCP", ascii("profile-bytes")),
    webpChunk("EXIF", exifPayload()),
    webpChunk("XMP ", xmpPayload())
  ),
  ascii(`appended ${SECRET}`),
]);

const gifSubBlocks = (data) => {
  const out = [];
  for (let offset = 0; offset < data.length; offset += 255) {
    const slice = data.subarray(offset, offset + 255);
    out.push(Buffer.from([slice.length]), slice);
  }
  out.push(Buffer.alloc(1));
  return Buffer.concat(out);
};
const gifExtension = (label, data) => Buffer.concat([Buffer.from([0x21, label]), gifSubBlocks(data)]);
const GIF_HEADER = Buffer.concat([ascii("GIF89a"), Buffer.from([0x28, 0x00, 0x1e, 0x00, 0x80, 0x00, 0x00]), Buffer.alloc(6, 0x11)]);
const GIF_IMAGE = Buffer.concat([
  Buffer.from([0x2c, 0x00, 0x00, 0x00, 0x00, 0x28, 0x00, 0x1e, 0x00, 0x00]),
  Buffer.from([0x02]),
  gifSubBlocks(Buffer.alloc(20, 0x5a)),
]);
const GIF_TRAILER = Buffer.from([0x3b]);
const GIF_CLEAN = Buffer.concat([GIF_HEADER, gifExtension(0xf9, Buffer.from([0x00, 0x00, 0x00, 0x00])), GIF_IMAGE, GIF_TRAILER]);
const GIF_FULL = Buffer.concat([
  GIF_HEADER,
  gifExtension(0xfe, ascii(`comment ${SECRET}`)),
  gifExtension(0xff, ascii("XMP DataXMP")),
  gifExtension(0xff, ascii("NETSCAPE2.0")),
  gifExtension(0x01, ascii(`plain text ${SECRET}`)),
  gifExtension(0xf9, Buffer.from([0x00, 0x00, 0x00, 0x00])),
  GIF_IMAGE,
  GIF_TRAILER,
  ascii(`appended ${SECRET}`),
]);

/* ── the module under test ──────────────────────────────────────────────── */
const { stripImageMetadata, ImageMetadataError } = require("../utils/image-metadata");
const containsSecret = (buffer) => buffer.includes(ascii(SECRET)) || buffer.includes(ascii("28.6139N"));

(async () => {
  console.log("\n═══ What comes out ═══\n");

  await test("a JPEG loses EXIF, XMP, comments and anything appended — and keeps its pixels", () => {
    const result = stripImageMetadata(JPEG_FULL);
    assert.strictEqual(result.format, "jpeg");
    for (const label of ["EXIF", "XMP", "comment", "appended data"]) {
      assert.ok(result.removed.includes(label), `removed: ${result.removed.join(", ")}`);
    }
    assert.ok(!containsSecret(result.buffer), "the GPS coordinates are gone");
    assert.ok(!result.buffer.includes(ascii("Photoshop")), "the Photoshop block is gone");
    assert.ok(!result.buffer.includes(ascii("MPF")), "the hidden second image is gone");
    // What the picture needs is untouched.
    assert.ok(result.buffer.includes(JPEG_PIXELS), "entropy-coded data is byte-identical");
    assert.ok(result.buffer.includes(ascii("JFIF\0")), "the JFIF header stays");
    assert.ok(result.buffer.includes(ascii("ICC_PROFILE\0")), "the colour profile stays");
    assert.ok(result.buffer.includes(ascii("Adobe\0")), "the Adobe colour flag stays");
    assert.deepStrictEqual(result.buffer.subarray(0, 2), JPEG_SOI);
    assert.deepStrictEqual(result.buffer.subarray(-2), JPEG_EOI, "and it ends where the image ends");
  });

  await test("a PNG loses EXIF, text and time chunks — and keeps its pixels and colour profile", () => {
    const result = stripImageMetadata(PNG_FULL);
    assert.strictEqual(result.format, "png");
    assert.deepStrictEqual([...result.removed].sort(), ["appended data", "eXIf", "iTXt", "tEXt", "tIME", "zTXt"].sort());
    assert.ok(!containsSecret(result.buffer));
    assert.ok(result.buffer.includes(PNG_PIXELS), "the image data chunk is byte-identical");
    assert.ok(result.buffer.includes(ascii("iCCP")), "the colour profile stays");
    assert.ok(result.buffer.includes(ascii("IEND")));
  });

  await test("a WebP loses EXIF and XMP, and its header stops advertising them", () => {
    const result = stripImageMetadata(WEBP_FULL);
    assert.strictEqual(result.format, "webp");
    assert.deepStrictEqual(result.removed, ["EXIF", "XMP", "appended data"]);
    assert.ok(!containsSecret(result.buffer));
    const flags = result.buffer[20]; // RIFF(12) + chunk header(8) + first payload byte
    assert.strictEqual(flags & 0x0c, 0, "the EXIF and XMP feature bits are cleared");
    assert.strictEqual(flags & 0x30, 0x30, "ICC and alpha are untouched");
    assert.strictEqual(result.buffer.readUInt32LE(4), result.buffer.length - 8, "the RIFF size matches the file");
    assert.ok(result.buffer.includes(WEBP_PIXELS));
  });

  await test("a GIF loses its comment, plain text and XMP extension — and keeps the animation", () => {
    const result = stripImageMetadata(GIF_FULL);
    assert.strictEqual(result.format, "gif");
    assert.deepStrictEqual(result.removed, ["comment", "XMP", "plain text", "appended data"]);
    assert.ok(!containsSecret(result.buffer));
    assert.ok(result.buffer.includes(ascii("NETSCAPE2.0")), "looping still works");
    assert.ok(result.buffer.includes(GIF_IMAGE), "the frame is byte-identical");
  });

  await test("an image with nothing to remove is returned as the very same buffer", () => {
    for (const [name, clean] of [["JPEG", JPEG_CLEAN], ["PNG", PNG_CLEAN], ["WebP", WEBP_CLEAN], ["GIF", GIF_CLEAN]]) {
      const result = stripImageMetadata(clean);
      assert.strictEqual(result.buffer, clean, name);
      assert.deepStrictEqual(result.removed, [], name);
    }
  });

  await test("stripping twice changes nothing the second time", () => {
    for (const fixture of [JPEG_FULL, PNG_FULL, WEBP_FULL, GIF_FULL]) {
      const once = stripImageMetadata(fixture);
      const twice = stripImageMetadata(once.buffer);
      assert.deepStrictEqual(twice.buffer, once.buffer);
      assert.deepStrictEqual(twice.removed, []);
    }
  });

  await test("metadata hidden between the scans of a progressive JPEG is found too", () => {
    const progressive = Buffer.concat([
      JPEG_SOI,
      jpegSof(64, 48),
      jpegSos(),
      JPEG_PIXELS,
      jpegSegment(0xc4, Buffer.from([0x10, 0x01, 0x00])),
      jpegSegment(0xfe, ascii(`between scans ${SECRET}`)),
      jpegSos(),
      JPEG_PIXELS,
      JPEG_EOI,
    ]);
    const result = stripImageMetadata(progressive);
    assert.deepStrictEqual(result.removed, ["comment"]);
    assert.ok(!containsSecret(result.buffer));
    assert.strictEqual(result.buffer.includes(JPEG_PIXELS), true);
  });

  console.log("\n═══ What is refused ═══\n");

  const refuses = (name, bytes) =>
    test(name, () => {
      assert.throws(() => stripImageMetadata(bytes), ImageMetadataError);
    });

  await refuses("a JPEG that stops before its end-of-image marker", JPEG_CLEAN.subarray(0, JPEG_CLEAN.length - 3));
  await refuses("a JPEG with a segment that runs off the end", Buffer.concat([JPEG_SOI, Buffer.from([0xff, 0xe1, 0x7f, 0xff, 0x01])]));
  await refuses("a JPEG with bytes where a marker should be", Buffer.concat([JPEG_SOI, Buffer.from([0x12, 0x34, 0x56, 0x78])]));
  await refuses("a JPEG that has headers but no image", Buffer.concat([JPEG_SOI, jpegSof(1, 1), JPEG_EOI]));
  await refuses("a PNG whose chunk length is a lie", Buffer.concat([PNG_SIGNATURE, pngIhdr(), Buffer.from([0x7f, 0xff, 0xff, 0xff, 0x49, 0x44, 0x41, 0x54, 0, 0])]));
  await refuses("a PNG whose first chunk is not IHDR", Buffer.concat([PNG_SIGNATURE, PNG_PIXELS, pngIhdr(), pngChunk("IEND", Buffer.alloc(0))]));
  await refuses("a PNG with no IEND", PNG_CLEAN.subarray(0, PNG_CLEAN.length - 12));
  await refuses("a WebP whose declared size is larger than the file", (() => {
    const copy = Buffer.from(WEBP_CLEAN);
    copy.writeUInt32LE(copy.length + 4096, 4);
    return copy;
  })());
  await refuses("a WebP whose chunk runs past its container", (() => {
    const copy = Buffer.from(WEBP_CLEAN);
    copy.writeUInt32LE(0xffff, 16);
    return copy;
  })());
  await refuses("a GIF with no trailer", GIF_CLEAN.subarray(0, GIF_CLEAN.length - 1));
  await refuses("a GIF with a block that runs off the end", Buffer.concat([GIF_HEADER, Buffer.from([0x21, 0xfe, 0x40, 0x01])]));
  await refuses("a BMP", Buffer.concat([ascii("BM"), Buffer.alloc(60)]));
  await refuses("an SVG pretending to be an image", ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  await refuses("a handful of bytes", Buffer.from([0xff, 0xd8, 0xff]));

  console.log("\n═══ Through the upload path ═══\n");

  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "eventhub-uploads-"));
  process.env.UPLOADS_DIR = uploadsDir;
  delete process.env.CLOUDINARY_CLOUD_NAME;
  delete process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_SECRET;

  const assets = [];
  const MediaAsset = {
    create: async (doc) => {
      assets.push(doc);
      return doc;
    },
    updateOne: async () => ({ modifiedCount: 1 }),
  };
  const stubs = new Map([[path.join(__dirname, "../models/mediaAsset.model.js"), MediaAsset]]);
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (stubs.has(resolved)) return stubs.get(resolved);
    return originalLoad.call(this, request, parent, isMain);
  };
  const media = require("../services/media.service");

  await test("what is written to storage is the clean file, not the upload", async () => {
    const result = await media.uploadImage({ buffer: JPEG_FULL, mimetype: "image/jpeg", folder: "posters", uploadedBy: "u1" });
    assert.strictEqual(result.provider, "local");
    const stored = fs.readFileSync(path.join(uploadsDir, result.publicId.slice("local/".length)));
    assert.ok(!containsSecret(stored), "the coordinates never reached the disk");
    assert.strictEqual(stored.length, result.bytes);
    assert.strictEqual(assets.length, 1);
    assert.strictEqual(assets[0].bytes, stored.length);
    // The stored file is still an image the app itself can read.
    const dimensions = media.readDimensions(stored);
    assert.deepStrictEqual(dimensions, { width: 64, height: 48 });
  });

  await test("a file that cannot be parsed is refused, and nothing is stored", async () => {
    const before = fs.readdirSync(uploadsDir).length;
    await assert.rejects(
      media.uploadImage({ buffer: JPEG_CLEAN.subarray(0, JPEG_CLEAN.length - 3), mimetype: "image/jpeg", folder: "posters" }),
      (err) => err.status === 400 && /could not be read/.test(err.message)
    );
    assert.strictEqual(fs.readdirSync(uploadsDir).length, before);
  });

  await test("in production, with no storage provider configured, uploads are refused — not written to a public disk", async () => {
    process.env.NODE_ENV = "production";
    try {
      const before = fs.readdirSync(uploadsDir).length;
      await assert.rejects(
        media.uploadImage({ buffer: JPEG_CLEAN, mimetype: "image/jpeg", folder: "posters" }),
        (err) => err.status === 503 && err.code === "PROVIDER_UNAVAILABLE"
      );
      assert.strictEqual(fs.readdirSync(uploadsDir).length, before);
    } finally {
      delete process.env.NODE_ENV;
    }
  });

  await test("ALLOW_LOCAL_UPLOADS=1 is the explicit way to keep the disk fallback in production", async () => {
    process.env.NODE_ENV = "production";
    process.env.ALLOW_LOCAL_UPLOADS = "1";
    try {
      const result = await media.uploadImage({ buffer: JPEG_CLEAN, mimetype: "image/jpeg", folder: "posters" });
      assert.strictEqual(result.provider, "local");
    } finally {
      delete process.env.NODE_ENV;
      delete process.env.ALLOW_LOCAL_UPLOADS;
    }
  });

  Module._load = originalLoad;
  fs.rmSync(uploadsDir, { recursive: true, force: true });

  console.log(`\n  IMAGE METADATA: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("image metadata selftest crashed:", err);
  process.exit(1);
});
