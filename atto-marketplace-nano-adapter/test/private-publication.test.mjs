import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { readPrivate, recoverPublication } from '../dist/private-files.js';

function fixture(t, temporaryName = `.nano-${'a'.repeat(32)}.tmp`) {
    const directory = fs.mkdtempSync(join(tmpdir(), 'nano-private-publication-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const target = join(directory, 'fixture.json'), temporary = join(directory, temporaryName);
    const bytes = Buffer.from('{"fixture":true}\n');
    fs.writeFileSync(temporary, bytes, { mode: 0o600 });
    fs.linkSync(temporary, target);
    return { directory, target, temporary, bytes };
}

function mockFs(t, method, replacement) {
    const mock = t.mock.method(fs, method, replacement(fs[method]));
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

const posix = { skip: process.platform === 'win32' && 'Uses the POSIX temporary directory fixture.' };

test('publication recovery tolerates a peer completing cleanup after the directory snapshot', posix, t => {
    const { directory, target, temporary, bytes } = fixture(t);
    let cleaned = false;
    mockFs(t, 'readdirSync', original => (path, ...args) => {
        const names = original(path, ...args);
        if (path === directory && !cleaned) {
            cleaned = true;
            recoverPublication(target);
        }
        return names;
    });

    recoverPublication(target);
    assert.equal(cleaned, true);
    assert.equal(fs.existsSync(temporary), false);
    assert.deepEqual(readPrivate(target), bytes);
});

test('publication recovery tolerates a peer completing cleanup just before unlink', posix, t => {
    const { target, temporary, bytes } = fixture(t);
    let cleaned = false;
    mockFs(t, 'unlinkSync', original => path => {
        if (path === temporary && !cleaned) {
            cleaned = true;
            recoverPublication(target);
        }
        return original(path);
    });

    recoverPublication(target);
    assert.equal(cleaned, true);
    assert.equal(fs.existsSync(temporary), false);
    assert.deepEqual(readPrivate(target), bytes);
});

test('a vanished unrelated temporary entry does not make an unknown hard link safe', posix, t => {
    const { directory, target, temporary } = fixture(t, 'unrecognized.tmp');
    const unrelated = join(directory, `.nano-${'b'.repeat(32)}.tmp`);
    fs.writeFileSync(unrelated, '{}', { mode: 0o600 });
    mockFs(t, 'readdirSync', original => (path, ...args) => {
        const names = original(path, ...args);
        if (path === directory) fs.unlinkSync(unrelated);
        return names;
    });

    assert.throws(() => recoverPublication(target), { code: 'PRIVATE_FILE' });
    assert.equal(fs.existsSync(temporary), true);
    assert.equal(fs.lstatSync(target).nlink, 2);
});
