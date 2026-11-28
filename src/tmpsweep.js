// Uploads nobody committed.
//
// An import is two requests. The first writes the spreadsheet to the system
// temp directory and hands the filename back as a token; the second reads it,
// imports it and deletes it. A manager who previews a file and then closes
// the tab, or thinks better of it, never sends the second — and the file
// stays, up to 25 MB of it, for ever. The code had a comment saying "a
// sweeper removes stragglers". There was no sweeper.
//
// Narrow on purpose. The temp directory belongs to the whole machine, so
// this removes only files whose name is exactly multer's: thirty-two hex
// characters and no extension. A file somebody else put there, or one of
// ours still inside the window a commit might arrive in, is left alone.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Long enough that a manager can read a preview, go and ask somebody, and
// come back to press Import. Short enough that a 25 MB file nobody wanted is
// not still there tomorrow.
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const SWEEP_MS = 60 * 60 * 1000;

// multer's diskStorage filename: 32 hex characters, nothing else.
const MULTER_NAME = /^[0-9a-f]{32}$/;

let timer = null;

/**
 * Delete abandoned upload temp files.
 *
 * @param opts.dir     where to look (the system temp directory)
 * @param opts.maxAge  how old, in ms
 * @param opts.now     for the tests
 * @returns {{removed: string[], bytes: number, looked: number}}
 */
function sweep({ dir = os.tmpdir(), maxAge = MAX_AGE_MS, now = Date.now() } = {}) {
  const removed = [];
  let bytes = 0;
  let looked = 0;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { removed, bytes, looked, error: e.message };
  }
  for (const name of names) {
    if (!MULTER_NAME.test(name)) continue;
    looked += 1;
    const full = path.join(dir, name);
    let st;
    // A file that vanishes between the listing and the stat is somebody
    // else's commit finishing. That is the outcome, not an error.
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (now - st.mtimeMs < maxAge) continue;
    try {
      fs.unlinkSync(full);
      removed.push(name);
      bytes += st.size;
    } catch (e) { /* same reason */ }
  }
  return { removed, bytes, looked };
}

function start() {
  if (timer) return;
  const run = () => {
    try {
      const r = sweep();
      if (r.removed.length) {
        console.log(`tmp sweep: removed ${r.removed.length} abandoned upload(s), `
          + `${Math.round(r.bytes / 1024)} KB`);
      }
    } catch (e) {
      console.error('tmp sweep failed:', e.message);
    }
  };
  run();
  timer = setInterval(run, SWEEP_MS);
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { sweep, start, stop, MAX_AGE_MS, MULTER_NAME };
