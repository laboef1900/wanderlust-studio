import { execFileSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** `git status` alone ignores assume-unchanged and skip-worktree entries. */
export function assertVisibleIndex(uploader: string): void {
  const entries = execFileSync('git', ['-C', '..', 'ls-files', '-v', '-z'], {
    cwd: uploader, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  // ls-files -v lowercases assume-unchanged tags; S is skip-worktree. Scan
  // from the repository root, including site modules used by the writer.
  if (/(?:^|\0)[a-zS] /.test(entries)) throw new Error('Historical checkout has masked tracked files');
}

export async function verifyTar(dir: string, historical: boolean): Promise<void> {
  const importers = [join(dir, 'src', 'backup.ts')];
  if (!historical) importers.push(join(dir, 'test', 'restore-rehearsal.integration.test.ts'));
  // Node's parentURL resolver selects the import condition at each real importer,
  // without loading the package or inheriting preloads/extra export conditions.
  const result = execFileSync(process.execPath, ['--experimental-import-meta-resolve', '--input-type=module', '-e',
    `console.log(JSON.stringify(process.argv.slice(1).map(parent =>
      ['tar', 'tar/package.json'].map(id => import.meta.resolve(id, parent)))))`,
    ...importers.map((file) => pathToFileURL(file).href),
  ], { cwd: dir, encoding: 'utf8', env: {} });
  const resolutions: [string, string][] = JSON.parse(result);
  const expectedDir = join(await realpath(dir), 'node_modules', 'tar');
  const manifest = join(expectedDir, 'package.json');
  for (const [entryUrl, manifestUrl] of resolutions) {
    if (await realpath(fileURLToPath(manifestUrl)) !== manifest
        || !(await realpath(fileURLToPath(entryUrl))).startsWith(expectedDir + sep)) {
      throw new Error('Expected local ESM tar entry and package inside the selected uploader');
    }
  }
  const locked = JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8')).packages['node_modules/tar'].version;
  const installed = JSON.parse(await readFile(manifest, 'utf8'));
  if (installed.name !== 'tar' || installed.version !== locked || (historical ? locked !== '7.5.23' : !/^8\./.test(locked))) {
    throw new Error('Installed tar does not match the required writer and its lock');
  }
}
