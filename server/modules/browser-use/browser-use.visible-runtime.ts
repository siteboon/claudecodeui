import type { ChildProcess, StdioOptions } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import spawn from 'cross-spawn';

import type { BrowserUseViewer } from '@/shared/types.js';
import { reserveFreePort } from '@/shared/utils.js';

import {
  isNoVncInstalled,
  resolveWebsockifyBin,
  resolveX11vncBin,
} from './browser-use.cobrowse-runtime.js';

type VisibleRuntime = {
  viewer: BrowserUseViewer;
  processes: ChildProcess[];
  /** What the browser needs in its environment to open on this display. */
  browserEnv: NodeJS.ProcessEnv;
};

const LOG_PROCESS_OUTPUT = process.env.CLOUDCLI_BROWSER_USE_RUNTIME_LOGS === 'true';
const START_TIMEOUT_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = 1_500;

/**
 * True where co-browse can be shown in the app. The viewer programs (Xvfb, x11vnc and
 * websockify) only exist on Linux; elsewhere the browser opens as a window on the host
 * desktop. Used by browser-use.service.ts to choose between the two.
 */
export function isVncViewerSupported(): boolean {
  return process.platform === 'linux';
}

/**
 * Hosted images name two library folders for x11vnc and the browser. Elsewhere the programs
 * come from the system's own packages and need nothing extra.
 */
function getViewerLibraryEnv(): NodeJS.ProcessEnv {
  const libraryPath = [
    process.env.CLOUDCLI_BROWSER_USE_X11VNC_LIB_DIR,
    process.env.CLOUDCLI_BROWSER_USE_X11VNC_EXTRA_LIB_DIR,
    process.env.LD_LIBRARY_PATH,
  ].filter(Boolean).join(':');
  return libraryPath ? { LD_LIBRARY_PATH: libraryPath } : {};
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** False once a program of the session has stopped. Used by browser-use.service.ts to offer Take control. */
export function isVisibleRuntimeRunning(processes: ChildProcess[]): boolean {
  return processes.every(isRunning);
}

function spawnRuntimeProcess(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdio?: StdioOptions } = {},
): ChildProcess {
  const child = spawn(command, args, {
    env: { ...process.env, ...options.env },
    stdio: options.stdio ?? ['ignore', 'ignore', 'pipe'],
  });
  const name = path.basename(command);
  // The output is always read, because a full pipe would block the program.
  child.stderr?.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (LOG_PROCESS_OUTPUT && text) {
      console.warn(`[Browser runtime] ${name}: ${text}`);
    }
  });
  child.on('error', (error) => {
    console.warn(`[Browser runtime] ${name} failed:`, error.message);
  });
  return child;
}

function assertRunning(processes: ChildProcess[], label: string): void {
  if (!isVisibleRuntimeRunning(processes)) {
    throw new Error(`${label} exited before the Browser viewer runtime was ready.`);
  }
}

function isListening(target: net.NetConnectOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(target);
    const finish = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(250);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitForListener(target: net.NetConnectOpts, label: string, processes: ChildProcess[]): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    assertRunning(processes, label);
    if (await isListening(target)) {
      return;
    }
    await delay(100);
  }
  throw new Error(`${label} did not start listening.`);
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (!isRunning(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

async function stopProcesses(processes: ChildProcess[]): Promise<void> {
  const running = processes.filter(isRunning);
  running.forEach((child) => child.kill('SIGTERM'));
  await Promise.all(running.map((child) => waitForExit(child, SHUTDOWN_TIMEOUT_MS)));

  const stubborn = running.filter(isRunning);
  if (stubborn.length > 0) {
    console.warn(`[Browser runtime] Force stopping ${stubborn.length} runtime process(es).`);
    stubborn.forEach((child) => child.kill('SIGKILL'));
    await Promise.all(stubborn.map((child) => waitForExit(child, 500)));
  }
}

/**
 * The key file that a program needs to reach the display, in the format of `xauth`. Without one,
 * every account on this machine could look at the browser and type in it. It holds one entry
 * that counts for any display, because Xvfb chooses the number itself.
 */
function writeDisplayKey(filePath: string): void {
  const anyAddress = Buffer.from([0xff, 0xff]);
  const withLength = (value: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return Buffer.concat([length, value]);
  };
  const [address, displayNumber] = [Buffer.alloc(0), Buffer.alloc(0)];
  const fields = [address, displayNumber, Buffer.from('MIT-MAGIC-COOKIE-1'), randomBytes(16)];
  fs.writeFileSync(filePath, Buffer.concat([anyAddress, ...fields.map(withLength)]), { mode: 0o600 });
}

/** Xvfb picks a free display by itself and writes its number to the fourth pipe. */
function readDisplay(xvfb: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Xvfb did not report an available display.')),
      START_TIMEOUT_MS,
    );
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    xvfb.once('error', fail);
    xvfb.once('exit', (code, signal) => {
      fail(new Error(`Xvfb exited before reporting a display (${signal || code}).`));
    });

    let output = '';
    xvfb.stdio[3]?.on('data', (chunk) => {
      output += String(chunk);
      // The number ends with a line break. Without it, only a part may have arrived.
      const display = /^(\d+)\n/.exec(output)?.[1];
      if (display) {
        clearTimeout(timer);
        resolve(`:${display}`);
      }
    });
  });
}

/**
 * Starts the display, x11vnc and websockify for one co-browse session. Any web page can open a
 * WebSocket to a local port, so x11vnc listens on a private socket file instead of a port, and
 * websockify accepts only the secret origin that this server sends. Used by
 * browser-use.service.ts, which passes the result to {@link stopVisibleRuntime} at the end.
 */
export async function startVisibleRuntime(): Promise<VisibleRuntime> {
  const x11vncBin = resolveX11vncBin();
  const websockifyBin = resolveWebsockifyBin();
  if (!x11vncBin || !websockifyBin || !isNoVncInstalled()) {
    throw new Error('A part of the co-browse viewer is missing. Install the Browser runtime again.');
  }

  const processes: ChildProcess[] = [];
  const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-viewer-'));
  const vncSocket = path.join(socketDir, 'vnc.sock');
  const displayKey = path.join(socketDir, 'display.key');
  const websockifyOrigin = `http://${randomUUID()}.invalid`;

  try {
    writeDisplayKey(displayKey);
    const xvfb = spawnRuntimeProcess(
      'Xvfb',
      ['-displayfd', '3', '-screen', '0', '1440x900x24', '-auth', displayKey, '-nolisten', 'tcp'],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] },
    );
    processes.push(xvfb);
    const display = await readDisplay(xvfb);

    processes.push(spawnRuntimeProcess(x11vncBin, [
      '-display', display,
      '-forever',
      '-shared',
      // Both are needed: without the second, x11vnc opens IPv6 port 5900 whenever it is free.
      '-rfbport', '0',
      '-rfbportv6', '0',
      '-unixsock', vncSocket,
      '-nopw',
      '-quiet',
    ], { env: { XAUTHORITY: displayKey, ...getViewerLibraryEnv() } }));
    await waitForListener({ path: vncSocket }, 'x11vnc', processes);

    const websockifyPort = await reserveFreePort();
    processes.push(spawnRuntimeProcess(websockifyBin, [
      '--auth-plugin', 'ExpectOrigin',
      '--auth-source', websockifyOrigin,
      '--unix-target', vncSocket,
      `127.0.0.1:${websockifyPort}`,
    ]));
    await waitForListener({ host: '127.0.0.1', port: websockifyPort }, 'websockify', processes);

    return {
      viewer: { websockifyPort, websockifyOrigin, socketDir, openViews: 0, lastViewClosedAt: 0 },
      processes,
      browserEnv: { DISPLAY: display, XAUTHORITY: displayKey, ...getViewerLibraryEnv() },
    };
  } catch (error) {
    await stopVisibleRuntime({ processes, viewer: { socketDir } });
    throw error;
  }
}

/** Stops the programs of a session and removes its socket folder. Used by browser-use.service.ts. */
export async function stopVisibleRuntime(
  runtime: { processes?: ChildProcess[]; viewer?: Pick<BrowserUseViewer, 'socketDir'> },
): Promise<void> {
  await stopProcesses(runtime.processes ?? []);
  if (runtime.viewer) {
    fs.rmSync(runtime.viewer.socketDir, { recursive: true, force: true });
  }
}
