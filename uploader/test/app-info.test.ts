import { describe, expect, it } from 'vitest';
import { resolveAppInfo } from '../src/app-info.js';

const tag = 'v0.28.2';
const sha = '05a457514816c6ecc4d12956ca4274aa2d5f12e8';

describe('running Studio build', () => {
  it('reports the release tag and the first ten characters of its commit', () => {
    expect(resolveAppInfo(tag, sha)).toEqual({ version: tag, build: '05a4575148' });
  });

  it.each([
    [undefined, undefined], ['', ''], [tag, undefined], [undefined, sha],
    ['0.28.2', sha], ['v00.28.2', sha], ['v0.28.2-rc.1', sha], [tag + '\n', sha],
    [tag, sha.slice(0, 10)], [tag, sha.slice(1) + 'g'], [tag, sha.toUpperCase()], [tag, sha + '\n'],
  ])('does not claim a release for incomplete or malformed metadata (%s, %s)', (version, revision) => {
    expect(resolveAppInfo(version, revision)).toEqual({ version: 'dev', build: 'unknown' });
  });
});
