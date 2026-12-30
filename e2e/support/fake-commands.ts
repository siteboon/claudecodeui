// The fakes as commands. CloudCLI runs Codex, Cursor and OpenCode, and Claude
// in the Shell tab, by name: whatever comes first on the PATH under that name.

import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes into `directory` one command per entry of `fakeFiles`: the command of
 * that name runs the fake in that file, with the Node that runs this script,
 * and passes its arguments on.
 */
export function writeFakeCommands(directory: string, fakeFiles: Record<string, string>) {
  fs.mkdirSync(directory, { recursive: true });
  for (const [command, fakeFile] of Object.entries(fakeFiles)) {
    fs.writeFileSync(
      path.join(directory, command),
      `#!/bin/sh\nexec ${asShellWord(process.execPath)} ${asShellWord(fakeFile)} "$@"\n`,
      { mode: 0o755 },
    );
  }
}

/**
 * The text as one word of a shell script, whatever characters it holds. Between
 * double quotes the shell would still read `$`, a backtick and `"` in the name
 * of the folder a checkout sits in.
 */
function asShellWord(text: string) {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
