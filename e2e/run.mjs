import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const targetArg = args[0] === 'worker' || args[0] === 'node' ? args.shift() : undefined;
const browserFlagIdx = args.indexOf('--brave');
const useBrave = browserFlagIdx !== -1;
if (useBrave) {
  args.splice(browserFlagIdx, 1);
}
const target = targetArg ?? (process.env.E2E_TARGET === 'worker' ? 'worker' : 'node');

const env = {
  ...process.env,
  E2E_TARGET: target,
};

if (useBrave && !env.E2E_BROWSER_PATH) {
  const braveCandidates = [
    path.join(
      process.env.LOCALAPPDATA || '',
      'BraveSoftware',
      'Brave-Browser',
      'Application',
      'brave.exe',
    ),
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  ];
  const foundBrave = braveCandidates.find((p) => p && fs.existsSync(p));
  if (!foundBrave) {
    console.error(
      '[e2e] Brave browser executable not found. Set E2E_BROWSER_PATH to brave.exe.',
    );
    process.exit(1);
  }
  env.E2E_BROWSER_PATH = foundBrave;
  console.log(`[e2e] Using Brave browser: ${foundBrave}`);
}

if (target === 'worker') {
  const clientDistIndex = path.join(rootDir, 'client', 'dist', 'index.html');
  if (!fs.existsSync(clientDistIndex)) {
    console.error(
      '[e2e] client/dist/index.html is missing. Run "npm run build --workspace=client" before running test:e2e:worker.',
    );
    process.exit(1);
  }
}

const playwrightCli = path.join(rootDir, 'node_modules', '@playwright', 'test', 'cli.js');
const child = spawn(process.execPath, [playwrightCli, 'test', ...args], {
  cwd: rootDir,
  stdio: 'inherit',
  env,
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  console.error('[e2e] Failed to launch Playwright CLI:', err);
  process.exit(1);
});
