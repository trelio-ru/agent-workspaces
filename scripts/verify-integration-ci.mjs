import {verifyHosted} from '@trelio/git-coordinator/hosted-ci';
const [mode, sha] = process.argv.slice(2);
if (!['--prepare', '--verify-tag'].includes(mode) || !/^[a-f0-9]{40}$/u.test(sha ?? '')) throw Error('Use --prepare SHA or --verify-tag SHA');
// The source tag verifier can read a local receipt but never run tests or
// publish a status. Keep native Codex discovery and the Windows VM separate.
const local = {
  supports: job => ['macos-latest', 'ubuntu-latest'].includes(job.labels?.[0])
    && job.name === 'Stable plugin shell (' + job.labels[0] + ')',
  run({command}) {
    if (process.versions.node !== '22.23.2') throw Error('Stable shell CI requires Node.js 22.23.2');
    command('npm', ['run', 'test:plugin-shell']);
  },
};
await verifyHosted(process.cwd(), sha, [{local, "file": "plugin-tests.yml", "jobs": ["Codex same-thread tool exposure", "Canonical main Git guard", "Codex Windows update without restart or changed hook trust", "Stable plugin shell (ubuntu-latest)", "Stable plugin shell (macos-latest)", "Stable plugin shell (windows-latest)"]}], {prepare: mode === '--prepare'});
