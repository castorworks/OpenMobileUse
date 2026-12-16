import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Pre-versioned workbenches redirected both output streams to this file.
// Check the most recent launch announcement before inspecting any process.
async function announced(log, url, signal) {
  const info = await lstat(log);
  if (!info.isFile() || (process.getuid && info.uid !== process.getuid())) return false;
  const file = await open(log, 'r');
  try {
    // Request logging can push the announcement far back during long runs.
    const buffer = Buffer.alloc(65536);
    let end = info.size, suffix = '';
    while (end > 0) {
      signal?.throwIfAborted();
      const size = Math.min(buffer.length, end);
      end -= size;
      const { bytesRead } = await file.read(buffer, 0, size, end);
      if (bytesRead !== size) return false;
      const lines = (buffer.toString('utf8', 0, size) + suffix).split(/\r?\n/);
      if (end) suffix = lines.shift().slice(0, 256);
      const latest = lines.findLast(line => line.startsWith('{"url":'));
      if (latest) return latest === JSON.stringify({ url });
    }
    return false;
  } finally {
    await file.close();
  }
}

// Keep a handle to the verified process across the caller's SQLite idle check.
// A closed pipe, timeout or failure to verify any attribute leaves it alone.
const inspectWindows = String.raw`
$ErrorActionPreference = 'Stop'
$netstat = Join-Path $env:SystemRoot 'System32/netstat.exe'
# Match the numeric addresses of a loopback listener without relying on the localized state column.
$listener = '^\s*TCP\s+127\.0\.0\.1:{0}\s+0\.0\.0\.0:0\s+\S+\s+([1-9]\d*)\s*$' -f $env:OMU_PORT
$pids = @(& $netstat -ano -p tcp | ForEach-Object { if ($_ -match $listener) { $Matches[1] } })
if ($LASTEXITCODE -ne 0 -or $pids.Count -ne 1) { exit 1 }
$target = [Diagnostics.Process]::GetProcessById([int]$pids[0])
$null = $target.Handle
$proc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$($target.Id)"
if ($proc.ExecutablePath -ine $env:OMU_EXE -or $proc.CommandLine -cne $env:OMU_COMMAND) { exit 1 }
$owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid
if ($owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
# The daemon holds the log open for writing. A stale log alone cannot qualify.
try {
  [IO.File]::Open($env:OMU_LOG, 'Open', 'Read', 'Read').Dispose()
  exit 1
} catch [IO.IOException] {
  if ($_.Exception.HResult -ne -2147024864) { exit 1 }
}
if ($target.HasExited) { exit 1 }
[Console]::WriteLine($target.Id)
if ([Console]::ReadLine() -cne 'stop' -or $target.HasExited) { exit 1 }
$target.Kill()
if (!$target.WaitForExit(1500)) { exit 1 }
exit 0
`;

async function windowsDaemon(port, argv, log, signal) {
  const system = process.env.SystemRoot;
  const shell = join(system, 'System32', 'WindowsPowerShell', 'v1.0');
  // Match the exact libuv spawn command, including quotes around paths with spaces.
  const command = argv.map(value => /[ \t]/.test(value) ? '"' + value + '"' : value).join(' ');
  const helper = spawn(join(shell, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', inspectWindows], {
    // A cold CIM query can take longer on a busy Windows host.
    windowsHide: true, timeout: 30_000, signal, stdio: ['pipe', 'pipe', 'ignore'],
    // Windows PowerShell uses PATHEXT to recognize netstat as executable.
    env: {
      SystemRoot: system, PSModulePath: join(shell, 'Modules'), PATHEXT: '.EXE',
      OMU_EXE: argv[0], OMU_COMMAND: command, OMU_LOG: log, OMU_PORT: port,
    },
  });
  const stopped = new Promise(resolve => {
    helper.once('error', () => resolve(false));
    helper.once('close', code => resolve(code === 0));
  });
  helper.stdin.on('error', () => {}); // The helper may exit before receiving a decision.
  const output = createInterface({ input: helper.stdout });
  const [line] = await Promise.race([once(output, 'line'), stopped.then(() => [])]);
  const pid = Number(line);
  const dispose = () => { if (!helper.stdin.writableEnded) helper.stdin.end(); };
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid || signal?.aborted) {
    dispose();
    return;
  }
  return {
    pid, dispose,
    async stop() {
      if (signal?.aborted || helper.stdin.writableEnded) return false;
      helper.stdin.end('stop\n');
      return stopped;
    },
  };
}

async function macDaemon(port, argv, log, signal) {
  const options = { signal, timeout: 3000, encoding: 'utf8', env: { LC_ALL: 'en_US.UTF-8' } };
  const lsof = async args => (await exec('/usr/sbin/lsof', ['-nP', '-a', ...args], options)).stdout.split('\n');
  const address = '127.0.0.1:' + port;
  const sockets = await lsof(['-u', String(process.getuid()), '-iTCP@' + address, '-sTCP:LISTEN', '-Fpn']);
  const owners = sockets.filter(field => /^p\d+$/.test(field));
  if (owners.length !== 1 || !sockets.includes('n' + address)) return;
  const id = owners[0].slice(1);
  const pid = Number(id);
  if (pid < 1 || pid === process.pid) return;
  const files = await lsof(['-p', id, '-d', '1,2', '-Ff', '--', log]);
  if (!files.includes('f1') || !files.includes('f2')) return;
  // Replacing the .app changes the executable's inode. Compare the process's
  // launch path and full arguments, not the new file's identity on disk.
  const executable = await exec('/bin/ps', ['-ww', '-p', id, '-o', 'comm='], options);
  if (executable.stdout.trim() !== argv[0]) return;
  const args = ['-ww', '-p', id, '-o', 'lstart=', '-o', 'command='];
  const { stdout } = await exec('/bin/ps', args, options);
  // Keep the full start time for the second check but compare argv separately.
  const command = stdout.replace(/^\s*\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}\s+/, '');
  if (command.trimEnd() !== argv.join(' ')) return;
  let available = true;
  return {
    pid,
    dispose() { available = false; },
    async stop() {
      if (!available || signal?.aborted) return false;
      available = false;
      try {
        // No async gap between checking the process generation and signalling it.
        if (execFileSync('/bin/ps', args, { ...options, stdio: 'pipe' }) !== stdout) return false;
        process.kill(pid, 'SIGTERM');
        const until = Date.now() + 6500;
        while (Date.now() < until) {
          await sleep(25);
          try { process.kill(pid, 0); }
          catch (error) { return error.code === 'ESRCH'; }
        }
      } catch { /* The process changed or could not be signalled. */ }
      return false;
    },
  };
}

export async function identifyLegacyDaemon({ directory, connection, node = process.execPath, entry, signal }) {
  try {
    const { url } = connection;
    const { port } = new URL(url);
    if (!port || url !== 'http://127.0.0.1:' + port || !entry) return;
    const log = join(directory, 'desktop-service.log');
    if (!await announced(log, url, signal)) return;
    const argv = [node, entry, 'serve', '--host', '127.0.0.1', '--port', '0', '--state-dir', directory];
    if (process.platform === 'win32') return await windowsDaemon(port, argv, log, signal);
    if (process.platform === 'darwin') return await macDaemon(port, argv, log, signal);
  } catch {
    signal?.throwIfAborted();
  }
}
