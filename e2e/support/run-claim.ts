// One end-to-end run at a time in a checkout. A run begins by emptying the
// folder its app keeps its database and home directory in, so a run that
// started next to another would take those away from under it, whatever ports
// the two were given.

import fs from 'node:fs';
import path from 'node:path';

export type RunClaim = {
  /** Counts another process as part of this run. While it is running, no other run starts. */
  add(pid: number): void;
  /** Gives the checkout free. For when every process of the run has ended. */
  release(): void;
};

/**
 * Claims the checkout for the run of process `pid`, or throws when a process
 * of another run is still running.
 *
 * A claim is a file in `claimsDirectory`, named after the process that made it
 * and listing the processes of its run. Every run writes its own file first
 * and only then looks for the files of others. Of two runs that start at the
 * same moment, at least one therefore finds the other's file and gives up.
 * Both may, and then neither has touched anything.
 */
export function claimRun(claimsDirectory: string, pid: number = process.pid): RunClaim {
  fs.mkdirSync(claimsDirectory, { recursive: true });
  const ownFile = path.join(claimsDirectory, String(pid));

  // A file that is already there under this run's own number is from a run
  // that was killed, whose number the system has since given to this process.
  // What that run started may still be going, so its claim is read before it
  // is written over.
  const leftByKilledRun = processesOf(ownFile).filter((processId) => processId !== pid && isRunning(processId));
  if (leftByKilledRun.length > 0) {
    throw refusal(leftByKilledRun, ownFile);
  }

  const processes = [pid];
  const writeOwnFile = () => fs.writeFileSync(ownFile, processes.join('\n'));
  writeOwnFile();

  for (const name of fs.readdirSync(claimsDirectory)) {
    if (name === String(pid) || !/^\d+$/.test(name)) {
      continue;
    }
    const file = path.join(claimsDirectory, name);
    const stillRunning = processesOf(file).filter(isRunning);
    if (stillRunning.length === 0) {
      // Released just now, or left behind by a run that was killed.
      fs.rmSync(file, { force: true });
      continue;
    }

    fs.rmSync(ownFile, { force: true });
    throw refusal(stillRunning, file);
  }

  return {
    add(processId) {
      processes.push(processId);
      writeOwnFile();
    },
    release() {
      fs.rmSync(ownFile, { force: true });
    },
  };
}

/** What a run is told when it may not start: which processes are in its way, and the way out when they are not a run. */
function refusal(stillRunning: number[], claimFile: string) {
  const one = stillRunning.length === 1;
  return new Error(
    `Another end-to-end run is using this checkout: ${one ? 'process' : 'processes'} ${stillRunning.join(' and ')} `
      + `${one ? 'is' : 'are'} still running. Stop it first. If ${one ? 'that process has' : 'those processes have'} `
      + `nothing to do with the tests, delete ${claimFile}.`,
  );
}

/**
 * The processes of the run a claim file stands for. The one in its name is the
 * one that made it, and is there from the moment the file exists; the file may
 * still be empty then.
 */
function processesOf(claimFile: string): number[] {
  let listed: string;
  try {
    listed = fs.readFileSync(claimFile, 'utf8');
  } catch {
    // Its run has released it since the directory was read.
    return [];
  }
  const processIds = [path.basename(claimFile), ...listed.split('\n')].map(Number);
  return [...new Set(processIds)].filter((processId) => Number.isInteger(processId) && processId > 0);
}

function isRunning(pid: number) {
  try {
    // Signal 0 sends nothing; it only checks that the process exists.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
