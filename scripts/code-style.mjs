import fs from 'node:fs/promises';
import { ESLint } from 'eslint';
import * as prettier from 'prettier';
import { maintainedFiles } from '../eslint.config.mjs';

const write = process.argv.includes('--write');
let failed = false;
for (const file of maintainedFiles) {
  const source = await fs.readFile(file, 'utf8');
  const options = { ...(await prettier.resolveConfig(file)), filepath: file };
  const formatted = await prettier.format(source, options);
  if (source === formatted) continue;
  if (write) await fs.writeFile(file, formatted);
  else {
    console.error(`Formatting differs: ${file}`);
    failed = true;
  }
}
const eslint = new ESLint();
const results = await eslint.lintFiles(maintainedFiles);
const formatter = await eslint.loadFormatter('stylish');
const diagnostics = formatter.format(results);
if (diagnostics) console.error(diagnostics);
if (results.some((result) => result.errorCount || result.warningCount)) failed = true;
if (failed) process.exitCode = 1;
else console.log(`Formatting and lint checks passed for ${maintainedFiles.length} maintained files.`);
