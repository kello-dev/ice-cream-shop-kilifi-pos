import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const serverDir = path.join(repoRoot, 'server');
const clientDir = path.join(repoRoot, 'client');
const stageServerDir = path.join(desktopDir, '.stage-server');
const stageClientDir = path.join(desktopDir, '.stage-client-dist');

function runNpm(cwd, args) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

function pruneDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['test', 'tests', '__tests__', 'docs', 'example', 'examples', '.github'].includes(entry.name)) {
        fs.rmSync(full, { recursive: true, force: true });
      } else {
        pruneDir(full);
      }
    } else {
      const lower = entry.name.toLowerCase();
      if (
        lower.endsWith('.map') ||
        lower.endsWith('.d.ts') ||
        lower.endsWith('.d.cts') ||
        lower.endsWith('.d.mts') ||
        lower.startsWith('readme') ||
        lower.startsWith('changelog')
      ) {
        fs.rmSync(full, { force: true });
      }
    }
  }
}

console.log('1/4 Building server and client...');
runNpm(serverDir, ['run', 'build']);
runNpm(clientDir, ['run', 'build']);

console.log('2/4 Preparing production-only server staging...');
fs.rmSync(stageServerDir, { recursive: true, force: true });
fs.rmSync(stageClientDir, { recursive: true, force: true });
fs.mkdirSync(stageServerDir, { recursive: true });
fs.mkdirSync(stageClientDir, { recursive: true });

fs.copyFileSync(path.join(serverDir, 'package.json'), path.join(stageServerDir, 'package.json'));
fs.copyFileSync(path.join(serverDir, 'package-lock.json'), path.join(stageServerDir, 'package-lock.json'));
fs.cpSync(path.join(serverDir, 'dist'), path.join(stageServerDir, 'dist'), { recursive: true });
fs.cpSync(path.join(clientDir, 'dist'), stageClientDir, { recursive: true });

console.log('3/4 Installing production-only server dependencies (npm ci --omit=dev --ignore-scripts)...');
runNpm(stageServerDir, ['ci', '--omit=dev', '--ignore-scripts']);

console.log('4/4 Pruning non-runtime files and verifying PGlite assets...');
pruneDir(path.join(stageServerDir, 'node_modules'));

const pgliteDist = path.join(stageServerDir, 'node_modules', '@electric-sql', 'pglite', 'dist');
for (const asset of ['index.js', 'postgres.wasm', 'postgres.data']) {
  const assetPath = path.join(pgliteDist, asset);
  if (!fs.existsSync(assetPath)) {
    throw new Error(`Missing required PGlite runtime asset: ${assetPath}`);
  }
}

console.log('Production server & client staging ready.');
