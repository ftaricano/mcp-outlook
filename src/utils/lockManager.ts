import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const LOCK_FILE_NAME = 'mcp-server.lock';

interface LockOwner {
  pid: number;
  host: string;
  pidNamespace: string | null;
  bootId: string | null;
  startTime: string;
}

/**
 * The install directory may be read-only (sandboxed callers), so the lock never
 * lives there. The last fallback must work with neither TMPDIR nor
 * XDG_RUNTIME_DIR set, because sandbox wrappers may strip both.
 */
export function resolveLockDir(env: NodeJS.ProcessEnv = process.env): {
  dir: string;
  sharedParent: boolean;
} {
  if (env.OUTLOOK_STATE_DIR) {
    return { dir: path.resolve(env.OUTLOOK_STATE_DIR), sharedParent: false };
  }
  if (env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)) {
    return { dir: path.join(env.XDG_RUNTIME_DIR, 'mcp-outlook'), sharedParent: false };
  }
  const suffix = process.getuid ? `-${process.getuid()}` : '';
  return { dir: path.join(os.tmpdir(), `mcp-outlook${suffix}`), sharedParent: true };
}

function readOrNull(read: () => string): string | null {
  try {
    return read().trim() || null;
  } catch {
    return null;
  }
}

/**
 * Start time of a live process, or null when it is gone, is a zombie, or cannot
 * be inspected. Together with the PID it tells a holder apart from a later
 * process that reused its number.
 */
function processStartTime(pid: number | 'self'): string | null {
  return readOrNull(() => {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      // The command name may contain spaces, so fields are counted after it:
      // index 0 is the state and index 19 is starttime (proc(5) fields 3 and 22).
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[0] === 'Z' || fields[0] === 'X' ? '' : (fields[19] ?? '');
    }
    return execFileSync(
      '/bin/ps',
      ['-o', 'lstart=', '-p', String(pid === 'self' ? process.pid : pid)],
      {
        encoding: 'utf-8',
        env: { LC_ALL: 'C', TZ: 'UTC' },
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
  });
}

function currentScope(): Pick<LockOwner, 'host' | 'pidNamespace' | 'bootId'> {
  return {
    host: os.hostname(),
    pidNamespace: readOrNull(() => fs.readlinkSync('/proc/self/ns/pid')),
    bootId: readOrNull(() => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8')),
  };
}

/** Anything that cannot be proven to be the server that wrote the lock is stale. */
function runningOwnerPid(content: string): number | null {
  let owner: Partial<LockOwner> | null;
  try {
    owner = JSON.parse(content) as Partial<LockOwner> | null;
  } catch {
    return null;
  }
  const pid = owner?.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  const scope = currentScope();
  if (
    owner?.host !== scope.host ||
    owner.pidNamespace !== scope.pidNamespace ||
    owner.bootId !== scope.bootId
  ) {
    return null;
  }
  const startTime = processStartTime(pid);
  return startTime !== null && startTime === owner.startTime ? pid : null;
}

/** A name under a world-writable directory can be squatted by another user. */
function assertPrivateDir(dir: string): void {
  if (!process.getuid) return;
  const stats = fs.lstatSync(dir);
  if (!stats.isDirectory() || stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory owned by this user`);
  }
}

export class LockManager {
  private readonly lockFilePath: string;
  private readonly lockDir: string;
  private readonly sharedParent: boolean;
  private ownedContent: string | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const { dir, sharedParent } = resolveLockDir(env);
    this.lockDir = dir;
    this.sharedParent = sharedParent;
    this.lockFilePath = path.join(dir, LOCK_FILE_NAME);
  }

  /**
   * Tries to acquire the lock.
   * Throws an error if the lock is held by another active process.
   */
  public acquire(): void {
    let runningPid: number | null = null;
    try {
      fs.mkdirSync(this.lockDir, { recursive: true, mode: 0o700 });
      if (this.sharedParent) assertPrivateDir(this.lockDir);

      const previous = this.readLock();
      if (previous !== null) {
        runningPid = runningOwnerPid(previous);
        if (runningPid === null) {
          console.error('Found stale lock. Removing...');
          fs.rmSync(this.lockFilePath, { force: true });
        }
      }

      if (runningPid === null) {
        const owner: LockOwner = {
          pid: process.pid,
          ...currentScope(),
          startTime: processStartTime('self') ?? '',
        };
        const content = JSON.stringify(owner);
        fs.writeFileSync(this.lockFilePath, content, { flag: 'wx', mode: 0o600 });
        this.ownedContent = content;
      }
    } catch (error) {
      throw new Error(
        `Failed to write lockfile at ${this.lockFilePath}: ${(error as Error).message}`
      );
    }

    if (runningPid !== null) {
      throw new Error(
        `Server is already running with PID ${runningPid}. Lockfile: ${this.lockFilePath}`
      );
    }
    console.error(`🔐 Lock acquired. PID: ${process.pid}`);
  }

  /**
   * Releases the lock if held.
   */
  public release(): void {
    if (this.ownedContent === null) return;
    try {
      // Only remove OUR lock: another server may have replaced it.
      if (this.readLock() === this.ownedContent) {
        fs.unlinkSync(this.lockFilePath);
        console.error('🔓 Lock released.');
      }
    } catch (error) {
      console.error(`Error releasing lock: ${(error as Error).message}`);
    }
    this.ownedContent = null;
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
