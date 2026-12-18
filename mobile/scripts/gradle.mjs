// Runs the Gradle wrapper in android/ on any OS: node scripts/gradle.mjs assembleDebug
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../android/', import.meta.url));
const win = process.platform === 'win32';
const result = win
  ? spawnSync('cmd.exe', ['/c', 'gradlew.bat', ...process.argv.slice(2)], { cwd, stdio: 'inherit' })
  : spawnSync('sh', ['./gradlew', ...process.argv.slice(2)], { cwd, stdio: 'inherit' });
process.exit(result.status ?? 1);
