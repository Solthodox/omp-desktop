'use strict';
// Children launched with detached:true on POSIX own a private process group.
// Never target the desktop, shell, or other externally launched OMP processes.
async function stopRpcProcess(child, { group, graceMs = 1200, forceMs = 2400, endMs = 3800 } = {}) {
  const exited = () => child.exitCode != null || child.signalCode != null;
  const signal = sig => {
    try {
      if (group && child.pid > 1) process.kill(-child.pid, sig);
      else if (!exited()) child.kill(sig);
      return true;
    } catch { return false; }
  };
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  let closed = false;
  const onClose = () => {
    closed = true;
    // Drop leftover children even if none inherited the RPC stdio handles.
    if (!group || !signal(0)) finish();
    else signal('SIGTERM');
  };
  child.once('close', onClose);
  const t1 = setTimeout(() => signal('SIGTERM'), graceMs);
  const t2 = setTimeout(() => {
    signal('SIGKILL');
    if (closed) finish();
  }, forceMs);
  const t3 = setTimeout(() => {
    signal('SIGKILL');
    for (const stream of child.stdio || []) stream?.destroy?.();
    finish();
  }, endMs);
  try {
    if (!child.stdin?.destroyed && !child.stdin?.writableEnded) child.stdin?.end();
    if (exited()) onClose();
    await ended;
    if (group && !exited() && !closed) throw Error('OMP process did not exit after termination.');
  } finally {
    for (const timer of [t1,t2,t3]) clearTimeout(timer);
    child.removeListener('close', onClose);
  }
}
module.exports = { stopRpcProcess };

