#!/usr/bin/env node
import { run } from './main.js';

const code = await run(process.argv.slice(2), {
  env: process.env,
  out: (l) => {
    process.stdout.write(`${l}\n`);
  },
  err: (l) => {
    process.stderr.write(`${l}\n`);
  },
});
process.exitCode = code;
