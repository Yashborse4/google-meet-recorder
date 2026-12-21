import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.cwd());
const distDir = resolve(root, 'dist');
const releaseDir = resolve(root, 'release');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
const version = manifest.version || '0.0.0';
const zipName = `meet-recorder-v${version}.zip`;
const zipPath = resolve(releaseDir, zipName);

console.log(`[package] Building production bundle for v${version}...`);
execSync('npm run build', { stdio: 'inherit', cwd: root });

if (!existsSync(distDir)) {
  throw new Error('dist/ directory not found after build');
}

mkdirSync(releaseDir, { recursive: true });
if (existsSync(zipPath)) {
  rmSync(zipPath, { force: true });
}

if (process.platform === 'win32') {
  const escapedSrc = resolve(distDir, '*').replace(/'/g, "''");
  const escapedDest = zipPath.replace(/'/g, "''");
  execSync(
    `pwsh -NoProfile -Command "Compress-Archive -Path '${escapedSrc}' -DestinationPath '${escapedDest}' -Force"`,
    { stdio: 'inherit', cwd: root }
  );
} else {
  execSync(`zip -r "${zipPath}" .`, { stdio: 'inherit', cwd: distDir });
}

console.log(`[package] Created ${zipPath}`);
