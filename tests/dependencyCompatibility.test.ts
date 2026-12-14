import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const from = (parent: NodeJS.Require, name: string) =>
  createRequire(parent.resolve(`${name}/package.json`));

// Walk the real chain: neither package is guaranteed to be hoisted to the root.
const archiver = from(from(require, 'exceljs'), 'archiver');

type Minimatch = (candidate: string, pattern: string) => boolean;

describe('legacy minimatch dependency compatibility', () => {
  it.each([
    ['glob', from(archiver, 'archiver-utils')],
    ['readdir-glob', archiver],
  ])('%s can expand braces with its declared dependency tree', (name, parent) => {
    const loaded = from(from(parent, name), 'minimatch')('minimatch') as
      Minimatch | { minimatch: Minimatch };
    const minimatch = typeof loaded === 'function' ? loaded : loaded.minimatch;

    expect(minimatch('a.txt', '{a,b}.txt')).toBe(true);
    expect(minimatch('c.txt', '{a,b}.txt')).toBe(false);
  });
});
