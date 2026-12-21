'use strict';

/**
 * Server-only: save .env so that it is either replaced completely or left as it was. Writing the live
 * file truncates it first, so a full disk or a crash mid-write lost every setting and secret.
 * Kept out of lib/env-file.js, which is also bundled into the browser.
 */
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { dirname, join } = require('node:path');

/** Errors from creating or renaming the temporary file that the operator fixes on the folder or mount. */
const FOLDER_REFUSALS = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);

/** A clearer message on the same error object, so `code` is kept; the logged stack follows it. */
function explain(error, message) {
  if (typeof error.stack === 'string') error.stack = error.stack.replace(error.message, () => message);
  error.message = message;
  return error;
}

function explainRefusal(error, target) {
  if (!FOLDER_REFUSALS.has(error.code)) return error;
  return explain(error, `Could not replace ${target} (${error.code}): the folder ${dirname(target)} must be `
    + 'writable by the user Rev4a runs as (in a sticky folder that user must also own the file), and the file must not '
    + 'be a separate mount. Neither may be immutable (chattr +i). The file was left unchanged.');
}

/** The file to replace (a symlink is followed, so it stays a link) and its owner; no owner for a new file. */
function findTarget(file, io) {
  let stats;
  try {
    stats = io.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { target: file, previous: null };
    throw error;
  }
  let target = file;
  if (stats.isSymbolicLink()) {
    try {
      // native: the JavaScript version drops '..' before following a linked folder, so it can name another
      // file than the one the system reads through this link.
      target = io.realpathSync.native(file);
      stats = io.statSync(target);
    } catch (error) {
      throw explain(error, `${file} is a symbolic link that cannot be followed (${error.code}): repair the link. Nothing was written.`);
    }
  }
  if (!stats.isFile()) {
    throw Object.assign(new Error(`${target} is not a regular file. Nothing was written.`), { code: 'EINVAL' });
  }
  return { target, previous: { uid: stats.uid, gid: stats.gid } };
}

/** Give the new file the previous owner. Only for root is a refusal fatal. */
function keepOwner(fd, target, previous, euid, io) {
  const { uid, gid } = io.fstatSync(fd);
  if (uid === previous.uid && gid === previous.gid) return;
  try {
    io.fchownSync(fd, previous.uid, previous.gid);
  } catch (error) {
    // A root-owned 0600 file could be unreadable by the service user: keep the old one.
    if (euid === 0) {
      throw explain(error, `Could not keep the owner of ${target} (${error.code}): Rev4a runs as root but may not give the new `
        + `file to ${previous.uid}:${previous.gid}. Allow it, or change the owner of the file. The file was left unchanged.`);
    }
    // Otherwise this process's user is the one Rev4a runs as; the group alone may still be kept.
    try { io.fchownSync(fd, -1, previous.gid); } catch { /* the new file keeps this process's group */ }
  }
}

/**
 * Replace `file` with `content`, mode 0600: a temporary file in the same folder, fsync, rename.
 * The folder must be writable; there is no in-place fallback. Throws with the old file untouched.
 * Synchronous on purpose: password setup must not yield between its last check and the write.
 * `io` and `euid` are for tests.
 */
function writeEnvFile(file, content, { io = fs, euid = process.geteuid?.() } = {}) {
  const { target, previous } = findTarget(file, io);
  const directory = dirname(target);
  // Named .env*: a file left by a crash is git-ignored wherever .env* is.
  const temporary = join(directory, `.env.tmp-${randomBytes(12).toString('hex')}`);
  let fd;
  try {
    // 'wx': never follow or truncate an existing path.
    fd = io.openSync(temporary, 'wx', 0o600);
  } catch (error) {
    throw explainRefusal(error, target);
  }
  // From here the temporary file is ours to remove.
  try {
    // The umask may have removed owner bits at creation. A mount without modes can refuse this: no reason to fail.
    try { io.fchmodSync(fd, 0o600); } catch { /* created 0600 at most */ }
    if (previous) keepOwner(fd, target, previous, euid, io);
    io.writeFileSync(fd, content, 'utf-8');
    io.fsyncSync(fd);
    const written = fd;
    fd = undefined; // a failed close must not be retried
    io.closeSync(written);
    try {
      io.renameSync(temporary, target);
    } catch (error) {
      throw explainRefusal(error, target);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { io.closeSync(fd); } catch { /* keep the original error */ }
    }
    try { io.unlinkSync(temporary); } catch { /* keep the original error */ }
    throw error;
  }
  try {
    const handle = io.openSync(directory, 'r');
    try { io.fsyncSync(handle); } finally { io.closeSync(handle); }
  } catch { /* Best effort: the new file is already in place, and not every platform can sync a folder. */ }
}

module.exports = { writeEnvFile };
