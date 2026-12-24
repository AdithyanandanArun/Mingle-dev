import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureRunTree } from './run-changes.ts';
import { makeRepo, tmpDir } from './test-utils.ts';

describe('run tree capture', () => {
  it('says why a snapshot is unavailable', async () => {
    expect(await captureRunTree(tmpDir())).toMatchObject({ status: 'unavailable', reason: 'this folder is not a Git repository' });
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'big.bin'), Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(await captureRunTree(repo)).toMatchObject({ status: 'unavailable', reason: 'a file is larger than 10 MB' });
  });
});
