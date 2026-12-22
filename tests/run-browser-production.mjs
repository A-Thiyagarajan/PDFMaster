import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, ['--test', 'tests/browser-tools.mjs'], {
  env: { ...process.env, PDFMASTER_TEST_MODE: 'production' },
  stdio: 'inherit'
});
process.exit(result.status ?? 1);
