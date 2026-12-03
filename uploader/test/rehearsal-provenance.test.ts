import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertVisibleIndex, verifyTar } from './rehearsal-provenance.js';

let root: string;
let uploader: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'writer-provenance-'));
  uploader = join(root, 'uploader');
  await mkdir(uploader);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('restore rehearsal provenance', () => {
  it.each(['--assume-unchanged', '--skip-worktree'])('refuses a masked edit outside uploader: %s', async (flag) => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH } });
    git('init', '-q');
    await mkdir(join(root, 'site'));
    const source = join(root, 'site', 'preview.ts');
    await writeFile(source, 'original');
    git('add', 'site/preview.ts');
    git('update-index', flag, 'site/preview.ts');
    await writeFile(source, 'silently changed');
    expect(git('diff-files', '--name-only')).toBe('');
    expect(() => assertVisibleIndex(uploader)).toThrow('masked tracked files');
  });

  it.each(['writer', 'extractor'])('rejects a substituted %s ESM entry despite a valid writer-side CommonJS entry', async (location) => {
    const localTar = join(uploader, 'node_modules', 'tar');
    const manifest = { name: 'tar', version: '8.0.2', exports: {
      '.': { import: './esm.mjs', require: './cjs.cjs' }, './package.json': './package.json',
    } };
    await mkdir(localTar, { recursive: true });
    await writeFile(join(localTar, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(localTar, 'cjs.cjs'), '');
    await writeFile(join(uploader, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/tar': { version: manifest.version } } }));
    const alternate = join(root, 'other.mjs');
    await writeFile(alternate, '');
    if (location === 'writer') await symlink(alternate, join(localTar, 'esm.mjs'));
    else {
      await writeFile(join(localTar, 'esm.mjs'), '');
      const shadow = join(uploader, 'test', 'node_modules', 'tar');
      await mkdir(shadow, { recursive: true });
      await writeFile(join(shadow, 'package.json'), JSON.stringify(manifest));
      await symlink(alternate, join(shadow, 'esm.mjs'));
    }
    expect(createRequire(join(uploader, 'src', 'backup.ts')).resolve('tar')).toMatch(/cjs\.cjs$/);
    await expect(verifyTar(uploader, false)).rejects.toThrow('Expected local ESM tar');
  });
});
