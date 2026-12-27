// Builds the web app, then runs the real-browser suite with E2E=1 (cross-platform env setting).
import { spawnSync } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

const build = spawnSync(npm, ['run', 'build:web'], { stdio: 'inherit', shell: process.platform === 'win32' });
if (build.status !== 0) process.exit(build.status ?? 1);

const run = spawnSync(npx, ['vitest', 'run', 'backend/src/e2e.browser.test.ts'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, E2E: '1' },
});
process.exit(run.status ?? 1);
