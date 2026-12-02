import assert from 'node:assert/strict';
import test from 'node:test';
import { localCommonsVersion } from '../scripts/installed-package.mjs';

test('local Commons versions retain their exact prerelease and build identifiers', t => {
  t.mock.property(process, 'env', { ...process.env });
  delete process.env.ATTO_COMMONS_LOCAL_VERSION;
  assert.equal(localCommonsVersion(), undefined);

  for (const version of ['8.1.0', '8.1.0-local.0', '8.1.0+sha.001', '8.1.0-local.0+git.abc123']) {
    process.env.ATTO_COMMONS_LOCAL_VERSION = version;
    assert.equal(localCommonsVersion(), version);
  }
});

test('local Commons versions reject malformed identifiers and npm ranges or shorthands', t => {
  t.mock.property(process, 'env', { ...process.env });
  for (const version of ['08.1.0', '8.1.0-local..1', '8.1.0-local.01', '8.1.0+',
    '^8.1.0', 'v8.1.0', ' 8.1.0', '8.1.0+git ']) {
    process.env.ATTO_COMMONS_LOCAL_VERSION = version;
    assert.throws(() => localCommonsVersion(), /exact semantic version/, version);
  }
});
