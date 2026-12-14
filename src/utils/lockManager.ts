import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const LOCK_FILE_NAME = 'mcp-server.lock';
const MKFIFO = '/usr/bin/mkfifo';

interface LockOwner {
  /** Names the holder's beacon. */
  id: string;
  pid: number;
  host: string;
  pidNamespace: string | null;
  bootId: string | null;
  startTime: string | null;
  /** Device and inode of the beacon the holder is reading; null without one. */
  beacon: string | null;
}

class LockHeldError extends Error {}

/**
 * The install directory may be read-only (sandboxed callers), so the lock never
 * lives there. The last fallback must work with neither TMPDIR nor
 * XDG_RUNTIME_DIR set, because sandbox wrappers may strip both.
 */
export function resolveLockDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OUTLOOK_STATE_DIR) return path.resolve(env.OUTLOOK_STATE_DIR);
  if (env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)) {
    return path.join(env.XDG_RUNTIME_DIR, 'mcp-outlook');
  }
  const suffix = process.getuid ? `-${process.getuid()}` : '';
  return path.join(os.tmpdir(), `mcp-outlook${suffix}`);
}

/** Whoever can write to the directory can replace the lock, wherever it came from. */
function assertPrivateDir(dir: string): fs.Stats {
  const stats = fs.lstatSync(dir);
  if (!process.getuid) return stats;
  if (!stats.isDirectory() || stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory owned by this user (expected mode 0700)`);
  }
  return stats;
}

function readOrNull(read: () => string): string | null {
  try {
    return read().trim() || null;
  } catch {
    return null;
  }
}

function currentScope(): Pick<LockOwner, 'host' | 'pidNamespace' | 'bootId'> {
  return {
    host: os.hostname(),
    pidNamespace: readOrNull(() => fs.readlinkSync('/proc/self/ns/pid')),
    bootId: readOrNull(() => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8')),
  };
}

/** Start time of a process, or null when it cannot be inspected. */
function processStartTime(pid: number): string | null {
  return readOrNull(() => {
    // A /proc mounted for another PID namespace would describe another process.
    if (fs.readlinkSync('/proc/self') !== String(process.pid)) return '';
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    // The command name may contain spaces, so fields are counted after it:
    // index 19 is starttime (proc(5) field 22).
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  });
}

const fileIdentity = (stats: fs.BigIntStats): string => `${stats.dev}:${stats.ino}`;

/**
 * A FIFO the holder keeps open for reading for as long as it lives. The kernel
 * closes it on any kind of death, so it tells a live holder from a dead one
 * even across PID namespaces, where PIDs mean nothing.
 */
function openBeacon(file: string): { fd: number; identity: string } | null {
  let fd: number | null = null;
  try {
    execFileSync(MKFIFO, ['-m', '600', file], { stdio: 'ignore' });
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    return { fd, identity: fileIdentity(fs.fstatSync(fd, { bigint: true })) };
  } catch {
    if (fd !== null) fs.closeSync(fd);
    // A FIFO nobody reads would tell every contender that this holder is dead.
    fs.rmSync(file, { force: true });
    return null;
  }
}

function probeBeacon(file: string, identity: string | null): 'alive' | 'dead' | 'unknown' {
  try {
    const stats = fs.lstatSync(file, { bigint: true });
    // Another inode (an overlay view, a swapped FIFO) says nothing about the holder's.
    if (!stats.isFIFO() || fileIdentity(stats) !== identity) return 'unknown';
    const { O_WRONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    fs.closeSync(fs.openSync(file, O_WRONLY | O_NONBLOCK | O_NOFOLLOW));
    return 'alive';
  } catch (error) {
    // ENXIO: the FIFO exists and nobody is reading it.
    return (error as NodeJS.ErrnoException).code === 'ENXIO' ? 'dead' : 'unknown';
  }
}

function parseOwner(content: string): LockOwner | null {
  try {
    const owner = JSON.parse(content) as Partial<LockOwner> | null;
    const valid =
      typeof owner?.id === 'string' &&
      /^[0-9a-f-]{36}$/.test(owner.id) &&
      Number.isInteger(owner.pid) &&
      (owner.pid as number) > 0 &&
      typeof owner.host === 'string';
    return valid ? (owner as LockOwner) : null;
  } catch {
    return null;
  }
}

/**
 * Only a proven death frees a lock; a holder that cannot be inspected keeps it.
 * Proof of life wins: a reader on the beacon, or the recorded process itself
 * wherever its PID means something here.
 */
function isProvenDead(owner: LockOwner, beaconFile: string): boolean {
  const scope = currentScope();
  if (owner.host !== scope.host) return false;
  // A boot both sides can name, and that differs, ended every earlier holder.
  if (owner.bootId && scope.bootId && owner.bootId !== scope.bootId) return true;
  const liveness = probeBeacon(beaconFile, owner.beacon);
  if (liveness === 'alive') return false;
  if (owner.bootId !== scope.bootId || owner.pidNamespace !== scope.pidNamespace) {
    return liveness === 'dead';
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    // EPERM means the process exists, so only ESRCH settles it here.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }
  // A start time unreadable on either side counts as the same process.
  const startTime = processStartTime(owner.pid);
  return startTime !== null && !!owner.startTime && startTime !== owner.startTime;
}

/** Publishes `source` as `target` in one step; false when `target` already exists. */
function tryLink(source: string, target: string): boolean {
  try {
    fs.linkSync(source, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

export class LockManager {
  private readonly lockFilePath: string;
  private readonly lockDir: string;
  private owned: { id: string; content: string } | null = null;
  private beaconFd: number | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.lockDir = resolveLockDir(env);
    this.lockFilePath = path.join(this.lockDir, LOCK_FILE_NAME);
  }

  /**
   * Tries to acquire the lock.
   * Throws an error if the lock is held by another active process.
   */
  public acquire(): void {
    // Windows offers neither the FIFO nor a start time, so a PID reused after a
    // crash would block startup for good. There is deliberately no lock there.
    if (process.platform === 'win32') {
      console.error('No single-instance lock on Windows: other copies are not excluded.');
      return;
    }
    try {
      fs.mkdirSync(this.lockDir, { recursive: true, mode: 0o700 });
      const before = assertPrivateDir(this.lockDir);
      this.claim();
      const after = assertPrivateDir(this.lockDir);
      if (after.dev !== before.dev || after.ino !== before.ino) {
        this.release();
        throw new Error(`${this.lockDir} was replaced while acquiring the lock`);
      }
    } catch (error) {
      if (error instanceof LockHeldError) throw error;
      throw new Error(
        `Failed to acquire lockfile at ${this.lockFilePath}: ${(error as Error).message}`
      );
    }
    console.error(`🔐 Lock acquired. PID: ${process.pid}`);
  }

  /**
   * Releases the lock if held.
   */
  public release(): void {
    if (this.owned === null) return;
    const { id, content } = this.owned;
    this.owned = null;
    try {
      // Only remove OUR lock. No one takes over a live holder, so it cannot
      // change between this read and the unlink.
      if (this.readLock() === content) {
        fs.unlinkSync(this.lockFilePath);
        console.error('🔓 Lock released.');
      }
      this.closeBeacon(id);
    } catch (error) {
      console.error(`Error releasing lock: ${(error as Error).message}`);
    }
  }

  private claim(): void {
    const id = randomUUID();
    const draft = `${this.lockFilePath}.${id}.tmp`;
    try {
      // Opened before publishing: a lock never names a beacon nobody is reading.
      const beacon = openBeacon(this.beaconPath(id));
      this.beaconFd = beacon?.fd ?? null;
      const owner: LockOwner = {
        id,
        pid: process.pid,
        ...currentScope(),
        startTime: processStartTime(process.pid),
        beacon: beacon?.identity ?? null,
      };
      const content = JSON.stringify(owner);
      fs.writeFileSync(draft, content, { flag: 'wx', mode: 0o600, flush: true });
      if (!tryLink(draft, this.lockFilePath)) this.takeOver(draft);
      this.owned = { id, content };
    } catch (error) {
      this.closeBeacon(id);
      throw error;
    } finally {
      fs.rmSync(draft, { force: true });
    }
  }

  private takeOver(draft: string): void {
    this.deadOwner(); // Reports a live holder without touching the mutex.

    // Only the mutex holder removes a lock, so nobody deletes a fresher one.
    // A mutex left by a crash blocks takeovers until it is removed by hand.
    const mutex = `${this.lockFilePath}.takeover`;
    try {
      fs.mkdirSync(mutex, 0o700);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new LockHeldError(
        `Server is already running or taking over the lock. If none is, remove ${mutex}`
      );
    }
    try {
      const stale = this.deadOwner();
      if (stale) {
        console.error('Found stale lock. Removing...');
        fs.unlinkSync(this.lockFilePath);
        fs.rmSync(this.beaconPath(stale.id), { force: true });
      }
      if (!tryLink(draft, this.lockFilePath)) {
        throw new LockHeldError(`Server is already running. Lockfile: ${this.lockFilePath}`);
      }
    } finally {
      fs.rmdirSync(mutex);
    }
  }

  /** The owner of a lock proven dead, null without a lock; throws when it holds. */
  private deadOwner(): LockOwner | null {
    const content = this.readLock();
    if (content === null) return null;
    const owner = parseOwner(content);
    if (owner && isProvenDead(owner, this.beaconPath(owner.id))) return owner;
    const who = owner ? ` with PID ${owner.pid}` : ' or left an unreadable lock';
    throw new LockHeldError(
      `Server is already running${who}. If it is not, remove ${this.lockFilePath}`
    );
  }

  private beaconPath(id: string): string {
    return `${this.lockFilePath}.${id}.alive`;
  }

  private closeBeacon(id: string): void {
    if (this.beaconFd !== null) {
      fs.closeSync(this.beaconFd);
      this.beaconFd = null;
    }
    fs.rmSync(this.beaconPath(id), { force: true });
  }

  private readLock(): string | null {
    try {
      return fs.readFileSync(this.lockFilePath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}
