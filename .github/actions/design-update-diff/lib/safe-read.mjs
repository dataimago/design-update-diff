/**
 * Reading one file out of an untrusted checkout (the marks step: node_modules after the
 * consumer's own build, and the consumer's pnpm-workspace.yaml). Zero dependencies.
 */
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { sep } from 'node:path';

const inside = (root, real) => real === root || real.startsWith(root + sep);

/**
 * Read `file` only if it realpaths inside `root` (already realpathed) and is a regular file of
 * at most `cap` bytes.
 * One open (never following a final symlink, never blocking on a FIFO), then fstat and a read of
 * at most cap + 1 bytes from that descriptor. The path is resolved again after the open and must
 * still name the same file inside `root`, so a swap between the check and the read is refused.
 */
export function safeRead(root, file, cap, what) {
  let real;
  try { real = realpathSync(file); } catch { throw new Error(`${what} is missing`); }
  if (!inside(root, real)) throw new Error(`${what} resolves outside the project`);
  let fd;
  try { fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw new Error(`${what} could not be opened`); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${what} is not a file`);
    let again;
    try { again = realpathSync(file); } catch { throw new Error(`${what} changed while it was read`); }
    const st2 = inside(root, again) ? statSync(again) : null;
    if (!st2 || st2.dev !== st.dev || st2.ino !== st.ino) throw new Error(`${what} changed while it was read`);
    const buf = Buffer.alloc(Math.min(st.size, cap) + 1);
    let n = 0, k;
    while (n < buf.length && (k = readSync(fd, buf, n, buf.length - n, n)) > 0) n += k;
    if (n > cap) throw new Error(`${what} is too large (${Math.max(st.size, n)} bytes; at most ${cap})`);
    return buf.toString('utf8', 0, n);
  } finally { closeSync(fd); }
}
