import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function writeJsonAtomic(file, value, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is not available on every supported filesystem */ }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw error;
  }
}
