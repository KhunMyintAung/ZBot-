import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STATE_DIR } from './config.js';
import { writeJsonAtomic } from './persistence.js';

// The dashboard/agent and the bot are separate processes. They talk through files:
//   state/bot.pid                 one running bot at a time
//   state/control.json            { paused, wantRunning }
//   state/commands/<id>.json      pending command
//   state/commands/<id>.processing.json  claimed by the bot, not yet acknowledged
//   state/commands/<id>.failed.json      permanent failure / retries exhausted
//
// A command is deleted only after its handler succeeds. If the bot crashes while
// handling it, startup recovery puts the processing file back into the queue.
export const commandDir = (stateDir = STATE_DIR) => path.join(stateDir, 'commands');
const pidFile = (stateDir = STATE_DIR) => path.join(stateDir, 'bot.pid');
const controlFile = (stateDir = STATE_DIR) => path.join(stateDir, 'control.json');

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const lockIsFresh = (file) => {
  try { return Date.now() - fs.statSync(file).mtimeMs < 30_000; }
  catch { return false; }
};
const hasPid = (info) => Number.isInteger(info?.pid) && info.pid > 1;

export function botProcess(stateDir = STATE_DIR) {
  const file = pidFile(stateDir);
  if (!fs.existsSync(file)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(info.pid) && info.pid > 1 && alive(info.pid) ? info : null;
  } catch { return null; }
}

// Called by the bot at start. Refuses to run a second bot on the same state/account.
export function acquireLock(cfg, { stateDir = STATE_DIR } = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = pidFile(stateDir);
  const owner = { pid: process.pid, started: Date.now(), mode: cfg.mode, market: cfg.market };
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let other;
    try { other = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { other = null; }
    if (other && Number.isInteger(other.pid) && other.pid > 1 && alive(other.pid)) {
      throw new Error(`Another bot is already running (pid ${other.pid}, started ${new Date(other.started).toLocaleString()}). Stop it first.`);
    }
    if (!hasPid(other) && lockIsFresh(file)) {
      throw new Error('The bot PID lock was just created or is temporarily unreadable. Refusing to remove it; retry after checking whether another bot is starting.');
    }
    let again;
    try { again = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { again = null; }
    if (again && Number.isInteger(again.pid) && again.pid > 1 && alive(again.pid)) {
      throw new Error(`Another bot acquired the lock (pid ${again.pid}). Stop it first.`);
    }
    if (!hasPid(again) && lockIsFresh(file)) {
      throw new Error('The bot PID lock changed during stale-lock recovery. Refusing to remove a recent lock.');
    }
    try { fs.unlinkSync(file); } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
    fd = fs.openSync(file, 'wx', 0o600);
  }
  try { fs.writeFileSync(fd, JSON.stringify(owner)); } finally { fs.closeSync(fd); }
  const release = () => {
    try {
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (info.pid === process.pid) fs.unlinkSync(file);
    } catch { /* already gone */ }
  };
  process.on('exit', release);
  return release;
}

export function readControl(stateDir = STATE_DIR) {
  try { return { paused: false, ...JSON.parse(fs.readFileSync(controlFile(stateDir), 'utf8')) }; }
  catch { return { paused: false }; }
}

export function writeControl(patch, stateDir = STATE_DIR) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const c = { ...readControl(stateDir), ...patch, updated: Date.now() };
  writeJsonAtomic(controlFile(stateDir), c);
  return c;
}

const COMMAND_TTL_MS = {
  open: 2 * 60e3,
  modify: 2 * 60e3,
  close: 15 * 60e3,
  closeAll: 15 * 60e3,
  stop: 15 * 60e3,
};
export const commandTtlMs = (type) => COMMAND_TTL_MS[type] ?? 5 * 60e3;

function ensureCommandDir(cmdDir) {
  fs.mkdirSync(cmdDir, { recursive: true, mode: 0o700 });
  return cmdDir;
}

export function queueCommand(cmd, { cmdDir = commandDir(), now = Date.now() } = {}) {
  ensureCommandDir(cmdDir);
  const id = `${now}-${crypto.randomBytes(4).toString('hex')}`;
  const record = {
    ...cmd,
    id,
    at: now,
    attempts: 0,
    nextAttemptAt: now,
    expiresAt: now + commandTtlMs(cmd.type),
  };
  writeJsonAtomic(path.join(cmdDir, `${id}.json`), record);
  return id;
}

function readCommandFile(file, status) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...record, file, status };
  } catch {
    return { file, status, type: 'invalid', at: 0, attempts: 0, nextAttemptAt: 0, expiresAt: 0 };
  }
}

export function pendingCommands({ cmdDir = commandDir(), includeProcessing = false } = {}) {
  if (!fs.existsSync(cmdDir)) return [];
  return fs.readdirSync(cmdDir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.failed.json'))
    .filter((f) => includeProcessing || !f.endsWith('.processing.json'))
    .sort()
    .map((f) => readCommandFile(path.join(cmdDir, f), f.endsWith('.processing.json') ? 'processing' : 'pending'))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || String(a.id).localeCompare(String(b.id)));
}

// Startup recovery: a processing file means the previous bot died before ack.
// Put it back unless it expired. Expired commands are removed rather than acted
// on at a stale price / in a changed account state.
export function recoverCommands({ cmdDir = commandDir(), now = Date.now() } = {}) {
  ensureCommandDir(cmdDir);
  const result = { recovered: [], expired: [], invalid: [] };
  for (const cmd of pendingCommands({ cmdDir, includeProcessing: true })) {
    if (cmd.type === 'invalid') {
      const failed = cmd.file.replace(/(\.processing)?\.json$/, '.failed.json');
      try { fs.renameSync(cmd.file, failed); } catch { fs.rmSync(cmd.file, { force: true }); }
      result.invalid.push(cmd);
      continue;
    }
    if (cmd.type === 'stop' || (cmd.expiresAt && cmd.expiresAt <= now)) {
      // A stop command is only for the bot process that was running when it was
      // queued. Never let it stop a later manual restart.
      fs.rmSync(cmd.file, { force: true });
      result.expired.push(cmd);
      continue;
    }
    if (cmd.status === 'processing') {
      const pendingFile = cmd.file.replace(/\.processing\.json$/, '.json');
      const { file, status, ...record } = cmd;
      writeJsonAtomic(cmd.file, {
        ...record,
        attempts: (record.attempts ?? 0) + 1,
        nextAttemptAt: now,
        lastError: 'Recovered after bot restart before command acknowledgement',
      });
      fs.renameSync(cmd.file, pendingFile);
      result.recovered.push(cmd);
    }
  }
  return result;
}

const retryDelayMs = (attempts) => [5e3, 15e3, 60e3, 180e3, 300e3][Math.min(attempts - 1, 4)];

// Claim -> handle -> ack. Transient failures are rescheduled; permanent errors
// and exhausted retries are kept as .failed.json for inspection instead of
// being silently dropped.
export async function processCommands(handler, {
  cmdDir = commandDir(),
  now = Date.now(),
  maxAttempts = (cmd) => (['close', 'closeAll', 'stop'].includes(cmd.type) ? 20 : 5),
  onFailure = null,
} = {}) {
  ensureCommandDir(cmdDir);
  const results = [];
  for (const cmd of pendingCommands({ cmdDir })) {
    if (cmd.type === 'invalid') {
      const failed = cmd.file.replace(/\.json$/, '.failed.json');
      try { fs.renameSync(cmd.file, failed); } catch { fs.rmSync(cmd.file, { force: true }); }
      results.push({ cmd, status: 'invalid' });
      continue;
    }
    if (cmd.expiresAt && cmd.expiresAt <= now) {
      fs.rmSync(cmd.file, { force: true });
      results.push({ cmd, status: 'expired' });
      continue;
    }
    if ((cmd.nextAttemptAt ?? 0) > now) {
      results.push({ cmd, status: 'waiting' });
      continue;
    }

    const processingFile = cmd.file.replace(/\.json$/, '.processing.json');
    try {
      fs.renameSync(cmd.file, processingFile); // atomic claim
    } catch {
      results.push({ cmd, status: 'claimed-by-other' });
      continue;
    }
    const claimed = { ...cmd, file: processingFile, status: 'processing' };
    try {
      const outcome = await handler(claimed);
      fs.rmSync(processingFile, { force: true }); // ack only after success
      results.push({ cmd: claimed, status: 'completed', outcome });
      if (outcome?.stop) break;
    } catch (error) {
      const attempts = (claimed.attempts ?? 0) + 1;
      const limit = typeof maxAttempts === 'function' ? maxAttempts(claimed) : maxAttempts;
      const exhausted = error.permanent === true || attempts >= limit || (claimed.expiresAt && claimed.expiresAt <= now + retryDelayMs(attempts));
      const { file, status, ...record } = claimed;
      const updated = {
        ...record,
        attempts,
        lastError: String(error.message ?? error).slice(0, 500),
        lastAttemptAt: now,
        nextAttemptAt: exhausted ? null : now + retryDelayMs(attempts),
      };
      writeJsonAtomic(processingFile, updated);
      const destination = processingFile.replace(/\.processing\.json$/, exhausted ? '.failed.json' : '.json');
      fs.renameSync(processingFile, destination);
      const result = { cmd: { ...updated, file: destination }, status: exhausted ? 'failed' : 'retry', error };
      results.push(result);
      if (onFailure) await onFailure(result).catch(() => {});
    }
  }
  return results;
}

export function clearCommands({ cmdDir = commandDir() } = {}) {
  for (const c of pendingCommands({ cmdDir })) fs.rmSync(c.file, { force: true });
}
