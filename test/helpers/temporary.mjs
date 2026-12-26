import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const tempRoot = path.resolve(process.env.CODEX2WEB_TEST_TMP || os.tmpdir());

export function temporary(t, label = 'unit') {
  fs.mkdirSync(tempRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempRoot, 'codex2web-' + label + '-'));
  if (t) t.after(() => removeTemporary(dir));
  return dir;
}

export async function removeTemporary(dir) {
  const parent = fs.realpathSync(tempRoot);
  if (path.dirname(dir) !== tempRoot || !path.basename(dir).startsWith('codex2web-') ||
      fs.realpathSync(dir) !== path.join(parent, path.basename(dir)) || fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error('Unsafe cleanup');
  }
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
