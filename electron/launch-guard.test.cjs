'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LaunchGuard } = require('./launch-guard.cjs');

function withTempDirs(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mrgoose-lg-'));
  const root = path.join(base, 'uploads');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  try {
    return fn({ root, outside });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function makeGuard(uploadRoot) {
  const calls = [];
  const guard = new LaunchGuard({
    uploadRoot,
    call: async (name, args) => {
      calls.push({ name, args });
      return { ok: true, text: 'ok' };
    },
  });
  return { guard, calls };
}

describe('LaunchGuard browser_file_upload confinement', () => {
  it('allows a regular file inside uploadRoot', async () => {
    await withTempDirs(async ({ root }) => {
      const file = path.join(root, 'note.txt');
      fs.writeFileSync(file, 'hello');
      const { guard, calls } = makeGuard(root);

      const res = await guard.run('browser_file_upload', { paths: [file] });

      assert.equal(res.ok, true);
      assert.equal(calls.length, 1);
    });
  });

  it('denies a symlink inside uploadRoot that points outside uploadRoot', async () => {
    await withTempDirs(async ({ root, outside }) => {
      const secret = path.join(outside, 'secret.txt');
      fs.writeFileSync(secret, 'top-secret');
      const link = path.join(root, 'escape.txt');
      fs.symlinkSync(secret, link);
      const { guard, calls } = makeGuard(root);

      const res = await guard.run('browser_file_upload', { paths: [link] });

      assert.equal(res.ok, false);
      assert.equal(res.code, 'UPLOAD_DENIED');
      assert.equal(calls.length, 0);
    });
  });

  it('denies a broken symlink inside uploadRoot', async () => {
    await withTempDirs(async ({ root, outside }) => {
      const link = path.join(root, 'dangling.txt');
      fs.symlinkSync(path.join(outside, 'missing.txt'), link);
      const { guard, calls } = makeGuard(root);

      const res = await guard.run('browser_file_upload', { paths: [link] });

      assert.equal(res.ok, false);
      assert.equal(res.code, 'UPLOAD_DENIED');
      assert.equal(calls.length, 0);
    });
  });
});
