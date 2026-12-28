import {verifyHosted} from '@trelio/git-coordinator/hosted-ci';
import {localCiNode} from './local-ci-node.mjs';
const [mode, sha] = process.argv.slice(2);
if (!['--prepare', '--verify-tag'].includes(mode) || !/^[a-f0-9]{40}$/u.test(sha ?? '')) throw Error('Use --prepare SHA or --verify-tag SHA');
// The source tag verifier can read a local receipt but never run tests or
// publish a status. Keep native Codex discovery and the Windows VM separate.
const local = {
  supports: job => ['macos-latest', 'ubuntu-latest'].includes(job.labels?.[0])
    && job.name === 'Stable plugin shell (' + job.labels[0] + ')',
  run({command, cwd, job, root}) {
    // GitHub checks out Git objects as well as files. The shell reads its
    // immutable component by revision and coordinator tests inspect HEAD.
    // Populate only this disposable export, without remotes, user hooks or
    // access to the developer's checkout through shared Git metadata.
    command('git', ['init', '-q', '--initial-branch=ci']);
    command('git', ['fetch', '--quiet', '--no-tags', cwd, job.head_sha]);
    command('git', ['reset', '-q', '--mixed', job.head_sha]);
    const env = localCiNode({root, command});
    command('npm', ['run', 'test:plugin-shell'], env);
  },
};
await verifyHosted(process.cwd(), sha, [{local, "file": "plugin-tests.yml", "jobs": ["Codex same-thread tool exposure", "Canonical main Git guard", "Codex Windows update without restart or changed hook trust", "Stable plugin shell (ubuntu-latest)", "Stable plugin shell (macos-latest)", "Stable plugin shell (windows-latest)"]}], {prepare: mode === '--prepare'});
