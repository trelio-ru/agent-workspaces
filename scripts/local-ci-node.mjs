// Test jobs run in the coordinator's disposable export. Its Node can differ
// from the one that launched the queue. Never ask npm/npx to resolve, install
// or run a package from this checkout to find a second interpreter.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// SHA-256 of package/bin/node from node-bin-darwin-arm64@22.23.2.
// Only this exact cached binary is eligible, never its package's scripts,
// .bin shims, npm configuration or other files from the developer's home.
const pin = '22.23.2';
const binaryHash = '18e387c90ab8a8400183e8bdd396376e1e875b91b4c874b894dcade7b35bf572';

export function localCiNode({root, command}, required = pin) {
  const accepts = version => required === '22' ? /^22\.\d+\.\d+$/u.test(version) : version === required;
  const bin = path.join(root, 'ci-node');
  const target = path.join(bin, 'node');
  fs.mkdirSync(bin);
  if (accepts(process.versions.node)) {
    // Keep the running interpreter even if another Node appears first in PATH.
    fs.symlinkSync(process.execPath, target);
  } else {
    const unavailable = new Error('Local CI requires an installed Node.js ' + required);
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || !accepts(pin)) throw unavailable;
    // npm keys a single-package exec cache by the first 16 hex characters
    // of SHA-512(package spec). Copy first and verify the private copy, so
    // cache eviction or replacement cannot change the executable after check.
    const key = createHash('sha512').update('node@' + pin).digest('hex').slice(0, 16);
    const cached = path.join(os.homedir(), '.npm', '_npx', key, 'node_modules', 'node', 'bin', 'node');
    try {
      if (!fs.lstatSync(cached).isFile()) throw unavailable;
      fs.copyFileSync(cached, target, fs.constants.COPYFILE_EXCL);
      if (createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== binaryHash) throw unavailable;
    } catch { throw unavailable; }
  }
  // The shared gate checks the job's OS and CPU against the coordinator.
  // Verify that npm's child PATH resolves to the selected version and CPU.
  const env = {PATH: bin + path.delimiter + process.env.PATH};
  command('node', ['-e', `
    const [version, os, arch] = process.argv.slice(1);
    if (process.versions.node !== version || process.platform !== os || process.arch !== arch) process.exit(1);
  `, accepts(process.versions.node) ? process.versions.node : pin, process.platform, process.arch], env);
  return env;
}
