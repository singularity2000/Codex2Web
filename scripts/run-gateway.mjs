import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

// WMI sets the isolated data directory as the working directory before Node starts.
const data = process.cwd();
process.env.CODEX2WEB_DATA_DIR = data;
process.env.CODEX2WEB_LAUNCHER = 'windows-independent';
const logger = name => (...args) => fs.appendFileSync(path.join(data, name), format(...args) + '\n');
console.log = logger('stdout.log');
console.error = logger('stderr.log');
try {
  await import('../src/cli.mjs');
} catch (error) {
  logger('bootstrap.log')(error.message);
  process.exitCode = 1;
}
