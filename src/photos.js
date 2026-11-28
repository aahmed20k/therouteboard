// Photographs attached to a practice.
//
// Two kinds, and they answer two different questions a rep actually has:
//
//   building   what does the front of this place look like? Asked by somebody
//              who has never been, looking for the right door in a business
//              park, late, with the engine running.
//   card       who do I ask for, and what is their direct line? Asked by
//              whoever picks the practice up next, about a card that would
//              otherwise be in somebody's wallet.
//
// Stored in the database rather than on disk, because the disk is wiped on
// every deploy — see the site_photos table in migrations/001_baseline.sql. The browser shrinks each
// photo before sending it, so what arrives is a couple of hundred kilobytes
// rather than the four megabytes a phone camera produces. The limit here is
// the backstop for anything that does not go through that path.

const db = require('./db');
const { words: W } = require('./terms');

const KINDS = { building: 'Front of the building', card: 'Business card' };
const MIMES = ['image/jpeg', 'image/png', 'image/webp'];

// Generous against a shrunk photo, mean against an unshrunk one. A phone
// photograph that arrives at full size is a bug in the page, not a thing to
// quietly accept and store a thousand of.
const MAX_BYTES = 3 * 1024 * 1024;

// Enough for a practice to have the front, the side entrance, the suite door
// and a few cards without the card turning into an album.
const MAX_PER_SITE = 8;

/**
 * What a file really is, read from its own first bytes.
 *
 * The browser's Content-Type is whatever the browser felt like saying, and on
 * an upload form it is partly whatever the sender chose. These three formats
 * each start with a signature that is cheap to check and hard to fake by
 * accident, so the stored mime is the one the bytes support rather than the
 * one the request claimed.
 */
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF'
    && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// Pixel dimensions, for showing the right shape of box before the image
// arrives. Read from the header rather than by decoding the whole picture;
// anything unreadable just comes back null, which the screen copes with.
function dimensions(buf, mime) {
  try {
    if (mime === 'image/png') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (mime === 'image/webp' && buf.slice(12, 16).toString('latin1') === 'VP8X') {
      return {
        width: 1 + buf.readUIntLE(24, 3),
        height: 1 + buf.readUIntLE(27, 3),
      };
    }
    if (mime === 'image/jpeg') {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xFF) { i += 1; continue; }
        const marker = buf[i + 1];
        // SOF0..SOF15, skipping the ones that are not frame headers
        if (marker >= 0xC0 && marker <= 0xCF
          && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch (e) { /* a header we cannot read is not worth failing an upload over */ }
  return { width: null, height: null };
}

/** Check an upload. Returns { error } or { mime, width, height }. */
function check(buf) {
  if (!buf || !buf.length) return { error: 'No picture arrived.' };
  if (buf.length > MAX_BYTES) {
    return {
      error: 'That picture is too big. It should have been shrunk before being sent — '
        + 'try again, and if it keeps happening say so.',
    };
  }
  const mime = sniff(buf);
  if (!mime || !MIMES.includes(mime)) {
    return { error: 'That file is not a JPEG, PNG or WebP picture.' };
  }
  return { mime, ...dimensions(buf, mime) };
}

async function listFor(siteId) {
  return db.many(
    `SELECT p.id, p.site_id, p.kind, p.mime, p.byte_size, p.width, p.height,
            p.caption, p.created_at, u.name AS taken_by_name
     FROM site_photos p LEFT JOIN users u ON u.id = p.taken_by
     WHERE p.site_id = $1
     ORDER BY p.kind, p.created_at DESC`,
    [siteId]
  );
}

async function add({ siteId, kind, buf, caption, userId }) {
  if (!KINDS[kind]) return { error: 'A photo is either of the building or of a card.' };
  const seen = check(buf);
  if (seen.error) return seen;

  const n = await db.one(
    'SELECT count(*)::int AS n FROM site_photos WHERE site_id = $1', [siteId]);
  if ((n && n.n) >= MAX_PER_SITE) {
    return {
      error: `That ${W().office} already has ${MAX_PER_SITE} pictures. Delete one before adding another.`,
    };
  }

  const row = await db.one(
    `INSERT INTO site_photos (site_id, kind, mime, bytes, byte_size, width, height, caption, taken_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id, site_id, kind, mime, byte_size, width, height, caption, created_at`,
    [siteId, kind, seen.mime, buf, buf.length, seen.width, seen.height,
      (caption || '').trim().slice(0, 200) || null, userId || null]
  );
  return { photo: row };
}

async function bytes(id) {
  return db.one('SELECT bytes, mime, byte_size FROM site_photos WHERE id = $1', [id]);
}

async function meta(id) {
  return db.one('SELECT id, site_id, kind, taken_by FROM site_photos WHERE id = $1', [id]);
}

async function remove(id) {
  return db.one('DELETE FROM site_photos WHERE id = $1 RETURNING id, site_id, kind', [id]);
}

module.exports = {
  KINDS, MIMES, MAX_BYTES, MAX_PER_SITE,
  sniff, dimensions, check, listFor, add, bytes, meta, remove,
};
