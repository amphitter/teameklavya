/**
 * Remove metadata from an image — without re-encoding it.
 *
 *   const { buffer, removed } = stripImageMetadata(original);
 *
 * A photo straight from a phone carries more than pixels. Its EXIF block can
 * hold the exact place and time it was taken, the device and its serial
 * number, and the owner's name; XMP and comment blocks carry whatever the
 * sending application put there. An event poster, an avatar or a "registration
 * file" is published to everyone — so the file that is stored and served must
 * not carry any of that.
 *
 * Why not an image library? The only metadata that matters here lives in a
 * handful of well-defined containers (JPEG APPn/COM segments, PNG ancillary
 * chunks, WebP EXIF/XMP chunks, GIF comment/application extensions). Removing
 * those is a structural edit: the compressed pixels are copied through
 * untouched, so nothing is re-compressed and the image is byte-for-byte the
 * same picture. No native dependency, no generation loss.
 *
 * The trade-off is that this has to be exact, so it is strict: a file whose
 * structure cannot be walked from end to end is REFUSED, never stored
 * "probably clean". A file that is too broken to parse is a file whose
 * contents we cannot vouch for.
 */
const SUPPORTED = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_COM = 0xfe;
const JPEG_TEM = 0x01;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Text, time and EXIF chunks. Everything else (IHDR, PLTE, IDAT, iCCP, sRGB,
// gAMA, tRNS, APNG chunks…) is part of how the picture looks and stays.
const PNG_DROP = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

// VP8X feature flags (RFC 9649 §2.3): ICC 0x20, alpha 0x10, EXIF 0x08, XMP 0x04.
const WEBP_FLAG_EXIF = 0x08;
const WEBP_FLAG_XMP = 0x04;

class ImageMetadataError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImageMetadataError";
  }
}

const malformed = (format) => new ImageMetadataError(`Not a well-formed ${format} image`);

function startsWith(buffer, offset, ascii) {
  return buffer.length >= offset + ascii.length && buffer.toString("latin1", offset, offset + ascii.length) === ascii;
}

/* ── JPEG ─────────────────────────────────────────────────────────────────
 * A JPEG is a sequence of marker segments. Every segment but six has a
 * two-byte length; the entropy-coded data after a start-of-scan marker is not
 * a segment and is copied through as it is. Metadata lives in APPn and COM
 * segments; anything after the end-of-image marker is appended data.
 */
function jpegLabel(marker, payload) {
  if (marker === JPEG_COM) return "comment";
  if (marker === 0xe1 && startsWith(payload, 0, "Exif\0\0")) return "EXIF";
  if (marker === 0xe1 && startsWith(payload, 0, "http://ns.adobe.com/xap")) return "XMP";
  return `APP${marker - 0xe0}`;
}

function jpegKeep(marker, payload) {
  if (marker === JPEG_COM) return false;
  // JFIF: the colour-space hint some decoders still want.
  if (marker === 0xe0) return startsWith(payload, 0, "JFIF\0");
  // ICC_PROFILE: colour accuracy for wide-gamut photos, and it carries no
  // personal data. Other APP2 payloads (FlashPix, multi-picture "motion
  // photo" streams that hide a second image or a video) are dropped.
  if (marker === 0xe2) return startsWith(payload, 0, "ICC_PROFILE\0");
  // Adobe: the colour-transform flag; without it CMYK and YCCK images decode
  // with the wrong colours.
  if (marker === 0xee) return startsWith(payload, 0, "Adobe");
  return marker < 0xe0 || marker > 0xef; // everything that is not APPn
}

function stripJpeg(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== JPEG_SOI) throw malformed("JPEG");
  const kept = [buffer.subarray(0, 2)];
  const removed = [];
  let pos = 2;
  let sawScan = false;

  while (pos < buffer.length) {
    if (buffer[pos] !== 0xff) throw malformed("JPEG");
    // Any number of 0xFF fill bytes may precede a marker.
    while (pos < buffer.length && buffer[pos] === 0xff && buffer[pos + 1] === 0xff) pos += 1;
    if (pos + 1 >= buffer.length) throw malformed("JPEG");
    const marker = buffer[pos + 1];

    if (marker === 0x00) throw malformed("JPEG"); // a stuffed byte outside image data
    if (marker === JPEG_EOI) {
      if (!sawScan) throw malformed("JPEG"); // image data that never started
      if (pos + 2 < buffer.length) removed.push("appended data");
      kept.push(buffer.subarray(pos, pos + 2));
      return finish(kept, removed, "jpeg", buffer);
    }
    if (marker === JPEG_TEM || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(buffer.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }

    if (pos + 4 > buffer.length) throw malformed("JPEG");
    const length = buffer.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > buffer.length) throw malformed("JPEG");
    const end = pos + 2 + length;
    const payload = buffer.subarray(pos + 4, end);

    if (jpegKeep(marker, payload)) kept.push(buffer.subarray(pos, end));
    else removed.push(jpegLabel(marker, payload));
    pos = end;

    if (marker === JPEG_SOS) {
      sawScan = true;
      // Entropy-coded data: bytes are escaped so that 0xFF only ever appears
      // as FF 00 or as a restart marker, so the next real marker is the next
      // 0xFF that is followed by something else.
      let scan = pos;
      for (;;) {
        const index = buffer.indexOf(0xff, scan);
        if (index === -1 || index + 1 >= buffer.length) throw malformed("JPEG"); // no end-of-image
        const next = buffer[index + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          scan = index + 2;
          continue;
        }
        kept.push(buffer.subarray(pos, index));
        pos = index;
        break;
      }
    }
  }
  throw malformed("JPEG"); // ran out of data before the end-of-image marker
}

/* ── PNG ──────────────────────────────────────────────────────────────────
 * A signature followed by length-prefixed, CRC-suffixed chunks. Only the
 * ancillary text, time and EXIF chunks are removed; their CRCs go with them.
 */
function stripPng(buffer) {
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw malformed("PNG");
  const kept = [buffer.subarray(0, 8)];
  const removed = [];
  let pos = 8;
  let first = true;
  for (;;) {
    if (pos + 12 > buffer.length) throw malformed("PNG");
    const length = buffer.readUInt32BE(pos);
    if (length > 0x7fffffff) throw malformed("PNG");
    const type = buffer.toString("latin1", pos + 4, pos + 8);
    const end = pos + 12 + length;
    if (end > buffer.length) throw malformed("PNG");
    if (first && type !== "IHDR") throw malformed("PNG");
    first = false;

    if (PNG_DROP.has(type)) removed.push(type);
    else kept.push(buffer.subarray(pos, end));

    if (type === "IEND") {
      if (end < buffer.length) removed.push("appended data");
      return finish(kept, removed, "png", buffer);
    }
    pos = end;
  }
}

/* ── WebP ─────────────────────────────────────────────────────────────────
 * A RIFF container: four-byte chunk ids, little-endian sizes, payloads padded
 * to an even length. EXIF and XMP are chunks of their own, and the VP8X
 * header has a flag for each that must be cleared when they are removed.
 */
function stripWebp(buffer) {
  if (buffer.length < 12 || buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WEBP") {
    throw malformed("WebP");
  }
  const declared = buffer.readUInt32LE(4);
  const containerEnd = 8 + declared;
  if (declared < 4 || containerEnd > buffer.length) throw malformed("WebP");

  // Walk first, decide second: VP8X comes BEFORE the EXIF/XMP chunks it
  // describes, so its flags can only be corrected once both are known.
  const found = [];
  let pos = 12;
  while (pos < containerEnd) {
    if (pos + 8 > containerEnd) throw malformed("WebP");
    const id = buffer.toString("latin1", pos, pos + 4);
    const size = buffer.readUInt32LE(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > containerEnd) throw malformed("WebP");
    const next = Math.min(dataEnd + (size & 1), containerEnd);
    found.push({ id, start: pos, next });
    pos = next;
  }

  const droppedExif = found.some((chunk) => chunk.id === "EXIF");
  const droppedXmp = found.some((chunk) => chunk.id === "XMP ");
  const chunks = [];
  const removed = [];
  for (const { id, start, next } of found) {
    if (id === "EXIF") {
      removed.push("EXIF");
    } else if (id === "XMP ") {
      removed.push("XMP");
    } else if (id === "VP8X" && (droppedExif || droppedXmp)) {
      const chunk = Buffer.from(buffer.subarray(start, next));
      let flags = chunk[8];
      if (droppedExif) flags &= ~WEBP_FLAG_EXIF;
      if (droppedXmp) flags &= ~WEBP_FLAG_XMP;
      chunk[8] = flags;
      chunks.push(chunk);
    } else {
      chunks.push(buffer.subarray(start, next));
    }
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.from(buffer.subarray(0, 12));
  header.writeUInt32LE(4 + body.length, 4);
  if (containerEnd < buffer.length) removed.push("appended data");
  return finish([header, body], removed, "webp", buffer);
}

/* ── GIF ──────────────────────────────────────────────────────────────────
 * A header, a logical screen descriptor with an optional colour table, then
 * image descriptors and extension blocks. Comments, plain text and the
 * application extensions that carry XMP are removed; graphic-control and
 * looping (NETSCAPE2.0) extensions are part of the animation and stay.
 */
function skipSubBlocks(buffer, pos) {
  for (;;) {
    if (pos >= buffer.length) throw malformed("GIF");
    const size = buffer[pos];
    pos += 1;
    if (size === 0) return pos;
    pos += size;
    if (pos > buffer.length) throw malformed("GIF");
  }
}

function stripGif(buffer) {
  const version = buffer.length >= 6 ? buffer.toString("latin1", 0, 6) : "";
  if (version !== "GIF87a" && version !== "GIF89a") throw malformed("GIF");
  if (buffer.length < 13) throw malformed("GIF");

  const kept = [buffer.subarray(0, 13)];
  const removed = [];
  let pos = 13;
  const globalTable = (buffer[10] & 0x80) !== 0 ? 3 * (1 << ((buffer[10] & 0x07) + 1)) : 0;
  if (pos + globalTable > buffer.length) throw malformed("GIF");
  if (globalTable) {
    kept.push(buffer.subarray(pos, pos + globalTable));
    pos += globalTable;
  }

  for (;;) {
    if (pos >= buffer.length) throw malformed("GIF"); // no trailer
    const introducer = buffer[pos];

    if (introducer === 0x3b) {
      if (pos + 1 < buffer.length) removed.push("appended data");
      kept.push(buffer.subarray(pos, pos + 1));
      return finish(kept, removed, "gif", buffer);
    }

    if (introducer === 0x21) {
      if (pos + 2 > buffer.length) throw malformed("GIF");
      const label = buffer[pos + 1];
      let drop = label === 0xfe || label === 0x01;
      if (label === 0xff) {
        const idLength = buffer[pos + 2];
        const identifier = idLength === undefined ? "" : buffer.toString("latin1", pos + 3, pos + 3 + idLength);
        drop = /xmp|adobe/i.test(identifier);
      }
      const end = skipSubBlocks(buffer, pos + 2);
      if (drop) removed.push(label === 0xfe ? "comment" : label === 0xff ? "XMP" : "plain text");
      else kept.push(buffer.subarray(pos, end));
      pos = end;
      continue;
    }

    if (introducer === 0x2c) {
      if (pos + 10 > buffer.length) throw malformed("GIF");
      const packed = buffer[pos + 9];
      const localTable = (packed & 0x80) !== 0 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
      const dataStart = pos + 10 + localTable;
      if (dataStart + 1 > buffer.length) throw malformed("GIF");
      const end = skipSubBlocks(buffer, dataStart + 1); // +1: LZW minimum code size
      kept.push(buffer.subarray(pos, end));
      pos = end;
      continue;
    }

    throw malformed("GIF");
  }
}

function finish(kept, removed, format, original) {
  // Nothing removed and nothing appended: hand back the very same buffer, so
  // "no metadata" costs nothing and callers can compare by identity.
  const buffer = removed.length === 0 ? original : Buffer.concat(kept);
  return { buffer, format, removed };
}

const STRIPPERS = {
  "image/jpeg": stripJpeg,
  "image/png": stripPng,
  "image/webp": stripWebp,
  "image/gif": stripGif,
};

/**
 * @param {Buffer} buffer  the image exactly as uploaded
 * @returns {{buffer: Buffer, format: string, removed: string[]}}
 *   `buffer` is the image with every metadata container removed; `removed`
 *   names what was taken out, for logs and tests. `buffer === input` when
 *   there was nothing to remove.
 * @throws {ImageMetadataError} if the bytes are not a well-formed JPEG, PNG,
 *   WebP or GIF. Callers must refuse the upload — never store the original.
 */
function stripImageMetadata(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) throw new ImageMetadataError("Not an image");
  let mime = null;
  if (buffer[0] === 0xff && buffer[1] === JPEG_SOI) mime = "image/jpeg";
  else if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) mime = "image/png";
  else if (startsWith(buffer, 0, "RIFF") && startsWith(buffer, 8, "WEBP")) mime = "image/webp";
  else if (startsWith(buffer, 0, "GIF8")) mime = "image/gif";
  if (!mime) throw new ImageMetadataError("Unsupported image format");
  return STRIPPERS[mime](buffer);
}

module.exports = { stripImageMetadata, ImageMetadataError, SUPPORTED };
