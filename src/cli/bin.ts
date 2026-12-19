#!/usr/bin/env node
import { runSpecovoCli } from './run-cli.js';

const FORCED_EXIT_CODE = 130;

runSpecovoCli(process.argv.slice(2), {
  daemonOptions: {
    workflow: true,
    signals: process,
    onForcedExit: (signal) => {
      process.stderr.write(`specovo: received ${signal} twice; forcing exit\n`);
      process.exit(FORCED_EXIT_CODE);
    },
  },
}).then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (error: unknown) => {
    process.stderr.write(`specovo: unexpected failure: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
