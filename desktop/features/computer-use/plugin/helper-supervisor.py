import os
import select
import signal
import subprocess
import sys


def run(helper):
    # flock execs this process with the lock held. Never pass its descriptor
    # (or the host lifetime pipe) to the helper or its detached indicator.
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    host = select.poll()
    host.register(3, select.POLLIN | select.POLLHUP | select.POLLERR)
    if stopping or host.poll(0):
        return 1

    child = subprocess.Popen([helper, 'mcp'], close_fds=True, start_new_session=True)
    try:
        while not stopping:
            status = child.poll()
            if status is not None:
                return 0 if status == 0 else 1
            if host.poll(100):
                break
    finally:
        if child.returncode is None:
            signal_child_group(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=0.75)
            except subprocess.TimeoutExpired:
                signal_child_group(child.pid, signal.SIGKILL)
                child.wait()
    return 1


def signal_child_group(pid, signum):
    try:
        os.killpg(pid, signum)
    except ProcessLookupError:
        pass


if __name__ == '__main__':
    sys.exit(run(sys.argv[1]))
