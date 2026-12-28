import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {localCiNode} from './local-ci-node.mjs';

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-node-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

// These adapters only run on macOS and Ubuntu. Windows runners need no
// symlink privileges and must never execute the macOS binary.
test('fresh PATH selects the running binary and verifies version, OS and CPU', {skip: process.platform === 'win32'}, t => {
  const root = directory(t);
  const original = process.env.PATH;
  const secret = 'CI_TEST_PRIVATE';
  process.env[secret] = 'fixture';
  process.env.PATH = root;
  t.after(() => { process.env.PATH = original; delete process.env[secret]; });
  let checked = false;
  const env = localCiNode({root, command(file, args, extra) {
    assert.deepEqual(Object.keys(extra), ['PATH']);
    const probe = values => spawnSync(file, values, {cwd: root, env: extra, encoding: 'utf8'});
    assert.equal(probe(args).status, 0);
    for (const index of [2, 3, 4]) {
      const invalid = args.slice();
      invalid[index] = 'different';
      assert.equal(probe(invalid).status, 1);
    }
    const child = probe(['-p', 'JSON.stringify([process.execPath, process.env.CI_TEST_PRIVATE])']);
    assert.deepEqual(JSON.parse(child.stdout), [process.execPath, null]);
    checked = true;
  }}, process.versions.node);
  assert.ok(checked);
  assert.equal(env.PATH.split(path.delimiter)[0], path.join(root, 'ci-node'));
});

test('a Node 22 workflow accepts another stable patch without reading any cache', {skip: process.platform === 'win32'}, t => {
  const root = directory(t);
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node');
  t.after(() => Object.defineProperty(process.versions, 'node', descriptor));
  Object.defineProperty(process.versions, 'node', {value: '22.23.4'});
  const command = t.mock.fn();
  localCiNode({root, command}, '22');
  assert.equal(command.mock.callCount(), 1);
  assert.equal(command.mock.calls[0].arguments[1][2], '22.23.4');
  assert.equal(fs.readlinkSync(path.join(root, 'ci-node', 'node')), process.execPath);
});

test('only a supported pinned binary may replace an incompatible launcher', t => {
  const home = directory(t);
  const cached = path.join(home, '.npm', '_npx', '5dad66f2cb301fc2', 'node_modules', 'node', 'bin', 'node');
  fs.mkdirSync(path.dirname(cached), {recursive: true});
  fs.writeFileSync(cached, 'untrusted', {mode: 0o700});
  // Never probe the user's cache. Simulate a different launcher on each OS
  // in this test process only. No command may reach npm or the bad binary.
  t.mock.method(os, 'homedir', () => home);
  for (const [object, key] of [[process, 'platform'], [process, 'arch'], [process.versions, 'node']]) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    t.after(() => Object.defineProperty(object, key, descriptor));
  }
  function check(platform, arch, version, required) {
    const root = directory(t);
    Object.defineProperty(process, 'platform', {value: platform});
    Object.defineProperty(process, 'arch', {value: arch});
    Object.defineProperty(process.versions, 'node', {value: version});
    assert.throws(() => localCiNode({root, command: () => assert.fail('unexpected command')}, required),
      /Local CI requires an installed Node/);
    return fs.existsSync(path.join(root, 'ci-node', 'node'));
  }
  assert.equal(check('darwin', 'x64', '24.0.0', '22'), false);
  assert.equal(check('linux', 'arm64', '24.0.0', '22'), false);
  assert.equal(check('darwin', 'arm64', '22.23.4', '22.23.2'), true);
  assert.equal(check('darwin', 'arm64', '22.23.2-rc.1', '22'), true);
  fs.unlinkSync(cached);
  assert.equal(check('darwin', 'arm64', '24.0.0', '22'), false);
});
