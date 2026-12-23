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
// Without a target the whole gate runs: the Node server first, then Cloudflare's local runtime.
const targets = targetArg
  ? [targetArg]
  : process.env.E2E_TARGET
    ? [process.env.E2E_TARGET === 'worker' ? 'worker' : 'node']
    : ['node', 'worker'];

const env = { ...process.env };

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
    console.error('[e2e] Brave browser executable not found. Set E2E_BROWSER_PATH to brave.exe.');
    process.exit(1);
  }
  env.E2E_BROWSER_PATH = foundBrave;
  console.log(`[e2e] Using Brave browser: ${foundBrave}`);
}

function run(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: rootDir, stdio: 'inherit', env, ...options });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => {
      console.error('[e2e] Failed to start:', err);
      resolve(1);
    });
  });
}

// Both targets serve the production build, so it must never be older than the source.
const viteCli = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
if ((await run([viteCli, 'build', '--logLevel', 'warn'], { cwd: path.join(rootDir, 'client') })) !== 0) {
  process.exit(1);
}

const playwrightCli = path.join(rootDir, 'node_modules', '@playwright', 'test', 'cli.js');
let failed = false;
for (const target of targets) {
  console.log(`\n[e2e] Target: ${target}`);
  const code = await run([playwrightCli, 'test', ...args], { env: { ...env, E2E_TARGET: target } });
  failed ||= code !== 0;
}
process.exit(failed ? 1 : 0);
