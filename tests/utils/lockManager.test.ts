import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LockManager, resolveLockDir } from '../../src/utils/lockManager.js';

const REPO_ROOT = resolve(process.cwd());
const BUILT_LOCK = pathToFileURL(join(REPO_ROOT, 'dist', 'utils', 'lockManager.js')).href;
const uidSuffix = process.getuid ? `-${process.getuid()}` : '';
const posixIt = process.platform === 'win32' ? it.skip : it;
// Start times and boot ids come from /proc.
const linuxIt = process.platform === 'linux' ? it : it.skip;

let sandbox: string;
let stateDir: string;
let lockFile: string;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(os.tmpdir(), 'outlook-lock-')));
  stateDir = join(sandbox, 'state');
  lockFile = join(stateDir, 'mcp-server.lock');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

const readOwner = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

const privateDir = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });

const origins = [
  ['OUTLOOK_STATE_DIR', () => ({ env: { OUTLOOK_STATE_DIR: stateDir }, dir: stateDir })],
  [
    'XDG_RUNTIME_DIR',
    () => ({ env: { XDG_RUNTIME_DIR: sandbox }, dir: join(sandbox, 'mcp-outlook') }),
  ],
  [
    'os.tmpdir()',
    () => {
      vi.spyOn(os, 'tmpdir').mockReturnValue(sandbox);
      return { env: {}, dir: join(sandbox, `mcp-outlook${uidSuffix}`) };
    },
  ],
] as const;

describe('lock location', () => {
  posixIt.each(origins)('creates a private directory from %s', (_name, origin) => {
    const { env, dir } = origin();
    const lock = new LockManager(env);
    lock.acquire();

    const file = join(dir, 'mcp-server.lock');
    expect(readOwner(file).pid).toBe(process.pid);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    lock.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('prefers OUTLOOK_STATE_DIR, then an absolute XDG_RUNTIME_DIR, then tmp', () => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(sandbox);
    const both = { OUTLOOK_STATE_DIR: stateDir, XDG_RUNTIME_DIR: sandbox };

    expect(resolveLockDir(both)).toBe(stateDir);
    expect(resolveLockDir({ OUTLOOK_STATE_DIR: '', XDG_RUNTIME_DIR: 'relative' })).toBe(
      join(sandbox, `mcp-outlook${uidSuffix}`)
    );
  });

  posixIt.each(origins)('refuses a %s directory others can write to', (_name, origin) => {
    const { env, dir } = origin();
    mkdirSync(dir);
    chmodSync(dir, 0o777);

    expect(() => new LockManager(env).acquire()).toThrow(/not a private directory/);
    expect(readdirSync(dir)).toEqual([]);
  });

  posixIt.each(origins)('refuses a symlink as the %s directory', (_name, origin) => {
    const { env, dir } = origin();
    const target = join(sandbox, 'target');
    privateDir(target);
    symlinkSync(target, dir);

    expect(() => new LockManager(env).acquire()).toThrow(/not a private directory/);
    expect(readdirSync(target)).toEqual([]);
  });

  posixIt.each(origins)('refuses a %s directory of another user', (_name, origin) => {
    const { env, dir } = origin();
    privateDir(dir);
    const uid = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    // The tmp fallback is named after the uid: pin the directory under test.
    const pinned = { OUTLOOK_STATE_DIR: resolveLockDir(env) };
    if (!existsSync(pinned.OUTLOOK_STATE_DIR)) privateDir(pinned.OUTLOOK_STATE_DIR);

    expect(() => new LockManager(pinned).acquire()).toThrow(/not a private directory/);
  });
});

describe('lock directory swapped during acquisition', () => {
  posixIt('refuses a directory replaced while the lock was being taken', () => {
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to);
      renameSync(stateDir, `${stateDir}.old`);
      mkdirSync(stateDir, { mode: 0o700 });
    });

    expect(() => new LockManager({ OUTLOOK_STATE_DIR: stateDir }).acquire()).toThrow(
      /was replaced/
    );
  });
});

describe('on Windows', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const setPlatform = () =>
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
  });

  it('takes no lock: a second copy starts and nothing is written', () => {
    setPlatform();
    const env = { OUTLOOK_STATE_DIR: stateDir };

    new LockManager(env).acquire();
    const second = new LockManager(env);
    second.acquire();
    second.release();

    expect(existsSync(stateDir)).toBe(false);
  });

  it('starts over a lock left by a crash whose PID is in use again, leaving it alone', () => {
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(lockFile, 'left behind');
    setPlatform();

    expect(() => new LockManager({ OUTLOOK_STATE_DIR: stateDir }).acquire()).not.toThrow();
    expect(readFileSync(lockFile, 'utf8')).toBe('left behind');
  });
});

describe('lock ownership', () => {
  const contender = () => new LockManager({ OUTLOOK_STATE_DIR: stateDir });

  /** A record naming this live process, with no beacon unless one is added. */
  function plant(change: Record<string, unknown> = {}) {
    const holder = contender();
    holder.acquire();
    const owner = readOwner(lockFile);
    holder.release();
    writeFileSync(lockFile, JSON.stringify({ ...owner, ...change }));
  }

  /** A real holder in its own process, keeping its beacon open until killed. */
  async function holder() {
    const child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { LockManager } from ${JSON.stringify(BUILT_LOCK)};
new LockManager({ OUTLOOK_STATE_DIR: ${JSON.stringify(stateDir)} }).acquire();
setInterval(() => {}, 1000);`,
    ]);
    await new Promise<void>((done, fail) => {
      child.stderr.on('data', (chunk) => String(chunk).includes('Lock acquired') && done());
      child.once('close', () => fail(new Error('holder exited')));
    });
    const kill = () =>
      new Promise<void>((done) => {
        child.once('close', () => done());
        child.kill('SIGKILL');
      });
    return { kill };
  }

  posixIt('refuses a second server while the holder is alive', () => {
    const first = contender();
    first.acquire();
    expect(() => contender().acquire()).toThrow(`already running with PID ${process.pid}`);
    first.release();
  });

  posixIt.each([
    ['another PID namespace', { pidNamespace: 'pid:[1]' }],
    ['a PID that looks dead', { pid: 2 ** 30 }],
    ['a start time that looks reused', { startTime: 'another-start' }],
  ])('keeps a live holder whose record shows %s, and frees it on death', async (_label, change) => {
    const live = await holder();
    try {
      writeFileSync(lockFile, JSON.stringify({ ...readOwner(lockFile), ...change }));
      expect(() => contender().acquire()).toThrow(/already running/);
    } finally {
      await live.kill();
    }

    contender().acquire();
    expect(readOwner(lockFile).pid).toBe(process.pid);
  });

  function expectTakeover(change: Record<string, unknown>) {
    plant(change);
    const before = readFileSync(lockFile, 'utf8');

    contender().acquire();

    expect(readOwner(lockFile).pid).toBe(process.pid);
    expect(readFileSync(lockFile, 'utf8')).not.toBe(before);
  }

  posixIt('replaces a lock left by a dead PID', () => expectTakeover({ pid: 2 ** 30 }));

  linuxIt.each([
    ['a reused PID (other start time)', { startTime: 'another-start' }],
    ['an earlier boot', { bootId: 'another-boot' }],
  ])('replaces a lock left by %s', (_label, change) => expectTakeover(change));

  posixIt('leaves no unread FIFO behind when the beacon cannot be opened', () => {
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const readEnd = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
      if (String(file).endsWith('.alive') && flags === readEnd) {
        throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      }
      return open(file, flags, mode);
    });
    const first = contender();
    first.acquire();

    expect(readdirSync(stateDir)).toEqual(['mcp-server.lock']);
    expect(readOwner(lockFile).beacon).toBeNull();
    expect(() => contender().acquire()).toThrow(/already running/);
    first.release();
  });

  /** A record for this live process whose beacon nobody is reading. */
  function plantUnreadBeacon(change: Record<string, unknown> = {}) {
    plant();
    const owner = readOwner(lockFile);
    const fifo = `${lockFile}.${owner.id}.alive`;
    execFileSync('mkfifo', [fifo]);
    const { dev, ino } = statSync(fifo, { bigint: true });
    writeFileSync(lockFile, JSON.stringify({ ...owner, beacon: `${dev}:${ino}`, ...change }));
  }

  posixIt.each([
    ['its start time matches', {}],
    ['its start time cannot be compared', { startTime: null }],
  ])('keeps a live PID despite an unread beacon when %s', (_label, change) => {
    plantUnreadBeacon(change);

    expect(() => contender().acquire()).toThrow(/already running/);
  });

  posixIt('ignores an unread FIFO that is not the one the holder opened', () => {
    plantUnreadBeacon({ beacon: '0:0', pidNamespace: 'pid:[1]' });

    expect(() => contender().acquire()).toThrow(/already running/);
  });

  posixIt('takes an unread beacon as death in another PID namespace', () => {
    plantUnreadBeacon({ pidNamespace: 'pid:[1]' });

    contender().acquire();

    expect(readOwner(lockFile).pid).toBe(process.pid);
  });

  posixIt.each([
    ['another PID namespace', { pidNamespace: 'pid:[1]', pid: 2 ** 30 }],
    ['another host', { host: 'another-host', bootId: 'another-boot' }],
    ['an unnamed boot', { bootId: null, pid: 2 ** 30 }],
    ['an unknown start time', { startTime: null }],
    ['an invalid PID', { pid: 'self' }],
  ])('keeps a lock it cannot prove dead: %s', (_label, change) => {
    plant(change);
    const before = readFileSync(lockFile, 'utf8');

    expect(() => contender().acquire()).toThrow(/already running/);
    expect(readFileSync(lockFile, 'utf8')).toBe(before);
  });

  posixIt('keeps the lock of a process it is not allowed to signal or inspect', () => {
    plant({ pid: 2 ** 30 });
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });

    expect(() => contender().acquire()).toThrow(/already running/);
  });

  posixIt.each(['', String(process.pid), 'null', '{not json'])(
    'keeps an unreadable lock %j',
    (content) => {
      privateDir(stateDir);
      writeFileSync(lockFile, content);

      expect(() => contender().acquire()).toThrow(/unreadable lock/);
      expect(readFileSync(lockFile, 'utf8')).toBe(content);
    }
  );

  posixIt('does not take over while another takeover is in progress', () => {
    plant({ pid: 2 ** 30 });
    mkdirSync(`${lockFile}.takeover`);

    expect(() => contender().acquire()).toThrow(/taking over/);
    expect(readOwner(lockFile).pid).toBe(2 ** 30);
  });

  posixIt('does not release a lock another server took over', () => {
    const lock = contender();
    lock.acquire();
    writeFileSync(lockFile, 'someone else');

    lock.release();

    expect(readFileSync(lockFile, 'utf8')).toBe('someone else');
  });

  posixIt(
    'lets exactly one of many concurrent contenders take a stale lock',
    async () => {
      const script = `const { LockManager } = await import(${JSON.stringify(BUILT_LOCK)});
while (Date.now() < Number(process.argv[1])) {}
try { new LockManager({ OUTLOOK_STATE_DIR: ${JSON.stringify(stateDir)} }).acquire(); console.log('ACQUIRED'); }
catch { console.log('REFUSED'); }
setInterval(() => {}, 1000);`;

      // Contenders stay alive until all have answered, so a late one never
      // finds an earlier winner already dead.
      for (let round = 0; round < 6; round += 1) {
        plant({ pid: 2 ** 30 });
        const at = String(Date.now() + 300);
        const children = Array.from({ length: 8 }, () =>
          spawn(process.execPath, ['--input-type=module', '-e', script, at])
        );
        const results = await Promise.all(
          children.map(
            (child) =>
              new Promise<string>((done) => {
                child.stdout.once('data', (chunk) => done(String(chunk).trim()));
              })
          )
        );
        await Promise.all(
          children.map(
            (child) =>
              new Promise<void>((done) => {
                child.once('close', () => done());
                child.kill('SIGKILL');
              })
          )
        );
        expect(results.filter((result) => result === 'ACQUIRED')).toHaveLength(1);
      }
    },
    120_000
  );
});

/**
 * The built server, installed in a directory it cannot write to and started
 * with neither TMPDIR nor XDG_RUNTIME_DIR, as a sandbox wrapper would.
 */
describe('server installed in a read-only root', () => {
  const children: ChildProcessWithoutNullStreams[] = [];
  let install: string;
  let fallbackTmp: string;
  let preload: string;

  beforeEach(() => {
    install = join(sandbox, 'install');
    fallbackTmp = join(sandbox, 'tmp');
    preload = join(sandbox, 'preload.cjs');
    mkdirSync(install);
    mkdirSync(fallbackTmp);
    cpSync(join(REPO_ROOT, 'dist'), join(install, 'dist'), { recursive: true });
    cpSync(join(REPO_ROOT, 'package.json'), join(install, 'package.json'));
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(install, 'node_modules'));
    // Keeps the run off the network and away from the real shared /tmp.
    writeFileSync(
      preload,
      `require('node:net').Socket.prototype.connect = () => { throw new Error('offline fixture'); };
require('node:os').tmpdir = () => ${JSON.stringify(fallbackTmp)};
`
    );
    chmodSync(install, 0o555);
  });

  afterEach(async () => {
    await Promise.all(children.splice(0).map(stop));
    chmodSync(install, 0o755);
  });

  function start(extraEnv: NodeJS.ProcessEnv = {}) {
    const child = spawn(
      process.execPath,
      ['--require', preload, join(install, 'dist', 'index.js')],
      {
        cwd: install,
        env: {
          HOME: sandbox,
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          OUTLOOK_KEYCHAIN_QUIET: '1',
          MICROSOFT_GRAPH_CLIENT_ID: '11111111-1111-4111-8111-111111111111',
          MICROSOFT_GRAPH_CLIENT_SECRET: 'fictional-secret',
          MICROSOFT_GRAPH_TENANT_ID: '22222222-2222-4222-8222-222222222222',
          ...extraEnv,
        },
      }
    );
    children.push(child);
    let stderr = '';
    const outcome = new Promise<{ acquired: boolean; stderr: string }>((done) => {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.includes('Lock acquired')) done({ acquired: true, stderr });
      });
      child.once('close', () => done({ acquired: false, stderr }));
    });
    return { child, outcome };
  }

  function stop(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals = 'SIGKILL') {
    return new Promise<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      child.once('close', () => done());
      child.kill(signal);
    });
  }

  posixIt.each([
    ['with OUTLOOK_STATE_DIR', true],
    ['without OUTLOOK_STATE_DIR', false],
  ])('starts %s, excludes a second copy and recovers after a crash', async (_label, useState) => {
    const env = useState ? { OUTLOOK_STATE_DIR: stateDir } : {};
    const expected = useState
      ? lockFile
      : join(fallbackTmp, `mcp-outlook${uidSuffix}`, 'mcp-server.lock');

    const first = start(env);
    expect((await first.outcome).acquired).toBe(true);
    expect(readOwner(expected).pid).toBe(first.child.pid);
    expect(existsSync(join(install, 'mcp-server.lock'))).toBe(false);

    const second = await start(env).outcome;
    expect(second.acquired).toBe(false);
    expect(second.stderr).toContain('already running');

    await stop(first.child);
    expect(existsSync(expected)).toBe(true);
    expect((await start(env).outcome).acquired).toBe(true);
  });
});
