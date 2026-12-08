#!/usr/bin/env node
import { buffer } from "node:stream/consumers";
import { login, logout, readAccessToken } from "./auth";
import { runCli } from "./cli";

// Not process.exit(), which can cut off output that is still going into a pipe.
process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  fetch,
  readToken: readAccessToken,
  login,
  logout,
  readStdin: () => buffer(process.stdin),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
