import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LockManager, resolveLockDir } from '../../src/utils/lockManager.js';

const REPO_ROOT = resolve(process.cwd());
const uidSuffix = process.getuid ? `-${process.getuid()}` : '';
const posixIt = process.platform === 'win32' ? it.skip : it;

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

/** A lock this very process wrote, i.e. one whose holder is provably alive. */
function liveOwner(): Record<string, unknown> {
  const holder = new LockManager({ OUTLOOK_STATE_DIR: stateDir });
  holder.acquire();
  return readOwner(lockFile);
}

describe('lock location', () => {
  posixIt('uses OUTLOOK_STATE_DIR when set, creating it as 0700', () => {
    const env = { OUTLOOK_STATE_DIR: stateDir, XDG_RUNTIME_DIR: join(sandbox, 'runtime') };
    const lock = new LockManager(env);
    lock.acquire();

    expect(readOwner(lockFile).pid).toBe(process.pid);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(lockFile).mode & 0o777).toBe(0o600);
    expect(existsSync(env.XDG_RUNTIME_DIR)).toBe(false);

    lock.release();
    expect(existsSync(lockFile)).toBe(false);
  });

  it('falls back to XDG_RUNTIME_DIR without OUTLOOK_STATE_DIR', () => {
    const lock = new LockManager({ XDG_RUNTIME_DIR: sandbox });
    lock.acquire();

    expect(existsSync(join(sandbox, 'mcp-outlook', 'mcp-server.lock'))).toBe(true);
    lock.release();
  });

  posixIt('falls back to a private directory under os.tmpdir() with no variable at all', () => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(sandbox);
    const dir = join(sandbox, `mcp-outlook${uidSuffix}`);
    const lock = new LockManager({ OUTLOOK_STATE_DIR: '', XDG_RUNTIME_DIR: 'relative' });
    lock.acquire();

    expect(existsSync(join(dir, 'mcp-server.lock'))).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(resolveLockDir({}).dir).toBe(dir);
    lock.release();
  });

  posixIt('refuses a shared-tmp directory that others can write to', () => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(sandbox);
    const dir = join(sandbox, `mcp-outlook${uidSuffix}`);
    mkdirSync(dir);
    chmodSync(dir, 0o777);

    expect(() => new LockManager({}).acquire()).toThrow(/not a private directory/);
    expect(existsSync(join(dir, 'mcp-server.lock'))).toBe(false);
  });
});

describe('lock ownership', () => {
  posixIt('refuses a second server while the holder is alive', () => {
    liveOwner();
    expect(() => new LockManager({ OUTLOOK_STATE_DIR: stateDir }).acquire()).toThrow(
      `Server is already running with PID ${process.pid}`
    );
  });

  posixIt.each([
    ['a reused PID (other start time)', { startTime: 'another-start' }],
    ['another PID namespace', { pidNamespace: 'pid:[1]' }],
    ['another boot', { bootId: 'another-boot' }],
    ['another host', { host: 'another-host' }],
    ['a dead PID', { pid: 2 ** 30 }],
    ['an invalid PID', { pid: 'self' }],
  ])('replaces a lock left by %s', (_label, change) => {
    writeFileSync(lockFile, JSON.stringify({ ...liveOwner(), ...change }));
    const before = readFileSync(lockFile, 'utf8');

    new LockManager({ OUTLOOK_STATE_DIR: stateDir }).acquire();

    expect(readOwner(lockFile).pid).toBe(process.pid);
    expect(readFileSync(lockFile, 'utf8')).not.toBe(before);
  });

  it.each(['', String(process.pid), 'null', '{not json'])(
    'replaces an unreadable lock %j',
    (content) => {
      mkdirSync(stateDir);
      writeFileSync(lockFile, content);

      new LockManager({ OUTLOOK_STATE_DIR: stateDir }).acquire();

      expect(readOwner(lockFile).pid).toBe(process.pid);
    }
  );

  it('does not release a lock another server took over', () => {
    const lock = new LockManager({ OUTLOOK_STATE_DIR: stateDir });
    lock.acquire();
    writeFileSync(lockFile, 'someone else');

    lock.release();

    expect(readFileSync(lockFile, 'utf8')).toBe('someone else');
  });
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
