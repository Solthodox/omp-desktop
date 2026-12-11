import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

child = -1
master = -1
terminate_at = None
shell_mode = False
termination_requested = False

def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

def write_all(fd, data):
    view = memoryview(data)
    while view:
        count = os.write(fd, view)
        view = view[count:]

def terminate(_sig, _frame):
    global terminate_at
    if child > 0:
        try:
            os.kill(child, signal.SIGTERM)
        except ProcessLookupError:
            pass
        terminate_at = time.monotonic() + 0.8

def pidfd_available():
    if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
        return False
    try:
        pidfd = os.pidfd_open(os.getpid(), 0)
        try:
            signal.pidfd_send_signal(pidfd, 0, None, 0)
        finally:
            os.close(pidfd)
        return True
    except OSError:
        return False


def main():
    global child, master, terminate_at, shell_mode
    executable, cwd = sys.argv[1], sys.argv[2]
    rows, cols = int(sys.argv[3]), int(sys.argv[4])
    args = json.loads(sys.argv[5])
    shell_mode = len(sys.argv) > 6 and sys.argv[6] == 'shell'
    if shell_mode:
        if args:
            raise ValueError('shell mode does not accept arguments')
        if not pidfd_available() and sys.platform != 'darwin':
            os.write(5, b'FPTY_PIDFD_UNAVAILABLE')
            sys.exit(1)
        run_shell(executable, cwd, rows, cols)
        return
    run_omp(executable, cwd, rows, cols, args)

def session_members_portable(target_sid, ps_output=None, getsid=os.getsid):
    members = []
    if target_sid <= 0:
        return members
    if ps_output is None:
        try:
            proc = subprocess.run(
                ['/bin/ps', '-A', '-o', 'pid=,stat='],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            ps_output = proc.stdout
        except OSError:
            return members
    for line in ps_output.splitlines():
        parts = line.split()
        if len(parts) < 2 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        state = parts[1][0]
        try:
            if getsid(pid) == target_sid:
                members.append((pid, state))
        except OSError:
            pass
    return members

def session_members():
    if not pidfd_available() and sys.platform == 'darwin':
        return session_members_portable(child)
    members = []
    if child <= 0:
        return members
    try:
        entries = os.listdir('/proc')
    except OSError:
        return members
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            with open('/proc/' + entry + '/stat', 'r', encoding='ascii', errors='replace') as stream:
                stat = stream.read()
            fields = stat[stat.rfind(') ') + 2:].split()
            if len(fields) > 3 and int(fields[3]) == child:
                members.append((int(entry), fields[0]))
        except (OSError, ValueError):
            pass
    return members

def signal_session(sig):
    use_pidfd = pidfd_available()
    for pid, _state in session_members():
        if not use_pidfd and sys.platform == 'darwin':
            try:
                if os.getsid(pid) == child:
                    os.kill(pid, sig)
            except (OSError, ProcessLookupError):
                pass
            continue
        try:
            pidfd = os.pidfd_open(pid, 0)
        except (OSError, ProcessLookupError):
            continue
        try:
            try:
                with open('/proc/' + str(pid) + '/stat', 'r', encoding='ascii', errors='replace') as stream:
                    stat = stream.read()
                fields = stat[stat.rfind(') ') + 2:].split()
                if len(fields) > 3 and int(fields[3]) == child:
                    signal.pidfd_send_signal(pidfd, sig, None, 0)
            except (OSError, ValueError, ProcessLookupError):
                pass
        finally:
            os.close(pidfd)

def reap_group():
    global terminate_at, termination_requested
    if child <= 0:
        termination_requested = True
        return
    signal_session(signal.SIGTERM)
    terminate_at = time.monotonic() + 0.8

def run_shell(executable, cwd, rows, cols):
    global child, master, terminate_at, termination_requested
    signal.signal(signal.SIGTERM, lambda *_: reap_group())
    signal.signal(signal.SIGINT, lambda *_: reap_group())
    exec_read, exec_write = os.pipe()
    os.set_inheritable(exec_write, False)
    child, master = pty.fork()
    if child == 0:
        try:
            os.close(exec_read)
            os.chdir(cwd)
            set_size(0, cols, rows)
            os.closerange(3, exec_write)
            os.closerange(exec_write + 1, 4096)
            os.execve(executable, [executable], os.environ.copy())
        except BaseException as exc:
            try:
                os.write(exec_write, str(exc).encode('utf-8', 'replace')[:4096])
            except OSError:
                pass
            os._exit(127)
    os.close(exec_write)
    if termination_requested:
        reap_group()
    exec_error = bytearray()
    while True:
        chunk = os.read(exec_read, 4096)
        if not chunk:
            break
        exec_error.extend(chunk)
    os.close(exec_read)
    try:
        os.write(5, b'F' + bytes(exec_error)[:4096] if exec_error else b'S')
    except BrokenPipeError:
        reap_group()
    finally:
        os.close(5)
    set_size(master, cols, rows)
    os.set_blocking(master, False)
    for fd in (3, 4):
        os.set_blocking(fd, False)
    input_open = True
    control_open = True
    output_open = True
    master_open = True
    child_exited = False
    cleanup_initiated = terminate_at is not None
    exit_code = None
    exit_signal = None
    input_buffer = bytearray()
    control_buffer = bytearray()
    while True:
        if not child_exited:
            info = os.waitid(os.P_PID, child, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            if info is not None and info.si_pid == child:
                child_exited = True
                if info.si_code == os.CLD_EXITED:
                    exit_code = info.si_status
                else:
                    exit_signal = info.si_status
        if child_exited and not cleanup_initiated:
            cleanup_initiated = True
            signal_session(signal.SIGTERM)
            terminate_at = time.monotonic() + 0.8
        if not input_open and not control_open and not cleanup_initiated:
            cleanup_initiated = True
            reap_group()
        if terminate_at is not None and time.monotonic() >= terminate_at:
            signal_session(signal.SIGKILL)
            terminate_at = None
        if child_exited and not master_open and not any(
            pid != child and state not in ('Z', 'X') for pid, state in session_members()
        ):
            break
        reads = [master] if master_open else []
        if input_open and len(input_buffer) < 65536:
            reads.append(4)
        if control_open:
            reads.append(3)
        writes = [master] if master_open and input_buffer else []
        try:
            readable, writable, _ = select.select(reads, writes, [], 0.1)
        except InterruptedError:
            continue
        for fd in readable:
            try:
                data = os.read(fd, 65536)
            except OSError as exc:
                data = b'' if exc.errno in (errno.EIO, errno.EBADF) else None
                if data is None:
                    raise
            if fd == 4:
                if data:
                    input_buffer.extend(data)
                else:
                    input_open = False
            elif fd == 3:
                if not data:
                    control_open = False
                else:
                    control_buffer.extend(data)
                    while b'\n' in control_buffer:
                        line, _, rest = control_buffer.partition(b'\n')
                        control_buffer[:] = rest
                        if line[:1] == b'R':
                            try:
                                width, height = map(int, line[1:].split(b',', 1))
                                if 1 <= width <= 1000 and 1 <= height <= 1000:
                                    set_size(master, width, height)
                            except (ValueError, OSError):
                                pass
            elif data:
                if output_open:
                    try:
                        write_all(1, data)
                    except OSError as exc:
                        if exc.errno not in (errno.EPIPE, errno.EBADF):
                            raise
                        output_open = False
                        if not cleanup_initiated:
                            cleanup_initiated = True
                            reap_group()
            else:
                master_open = False
                try:
                    os.close(master)
                except OSError:
                    pass
        for fd in writable:
            if fd == master and master_open and input_buffer:
                try:
                    count = os.write(master, input_buffer[:65536])
                    del input_buffer[:count]
                except BlockingIOError:
                    pass
                except OSError as exc:
                    if exc.errno != errno.EIO:
                        raise
                    input_buffer.clear()
    _, status = os.waitpid(child, 0)
    if exit_signal is not None:
        sys.exit(128 + exit_signal)
    sys.exit(exit_code if exit_code is not None else os.WEXITSTATUS(status))


def run_omp(executable, cwd, rows, cols, args):
    global child, master, terminate_at
    env = os.environ.copy()
    child_sideband_in, sideband_in = os.pipe()
    sideband_out, child_sideband_out = os.pipe()
    size_ready_read, size_ready_write = os.pipe()
    child, master = pty.fork()
    if child == 0:
        try:
            os.close(size_ready_write)
            os.close(sideband_in)
            os.close(sideband_out)
            os.dup2(child_sideband_in, 3)
            os.dup2(child_sideband_out, 4)
            os.close(child_sideband_in)
            os.close(child_sideband_out)
            os.chdir(cwd)
            if os.read(size_ready_read, 1) != b'1':
                raise RuntimeError('PTY size initialization failed')
            os.close(size_ready_read)
            for fd in range(5, 256):
                try:
                    os.close(fd)
                except OSError:
                    pass
            os.execve(executable, [executable, *args], env)
        except BaseException as exc:
            os.write(2, ('PTY exec failed: ' + str(exc) + '\n').encode('utf-8', 'replace'))
            os._exit(127)

    os.close(child_sideband_in)
    os.close(child_sideband_out)
    os.close(size_ready_read)
    set_size(master, cols, rows)
    os.write(size_ready_write, b'1')
    os.close(size_ready_write)
    for fd in (master, 3, 5, 6, sideband_in, sideband_out):
        os.set_blocking(fd, False)
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    terminal_buffer = bytearray()
    sideband_buffer = bytearray()
    control_buffer = bytearray()
    host_input_open = True
    host_sideband_open = True
    control_open = True
    master_open = True
    child_sideband_open = True
    child_reaped = False
    child_exit_status = None
    while True:
        if not child_reaped:
            waited, status = os.waitpid(child, os.WNOHANG)
            if waited == child:
                child_exit_status = status
                child_reaped = True
        if terminate_at is not None and time.monotonic() >= terminate_at and not child_reaped:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
            terminate_at = None
        if child_reaped and not master_open and not child_sideband_open:
            break
        reads = []
        writes = []
        if host_input_open and len(terminal_buffer) < 65536:
            reads.append(6)
        if host_sideband_open and len(sideband_buffer) < 65536:
            reads.append(3)
        if control_open and len(control_buffer) < 4096:
            reads.append(5)
        if master_open:
            reads.append(master)
        if child_sideband_open:
            reads.append(sideband_out)
        if terminal_buffer and master_open:
            writes.append(master)
        if sideband_buffer:
            writes.append(sideband_in)
        try:
            readable, writable, _ = select.select(reads, writes, [], 0.1)
        except InterruptedError:
            continue
        for fd in readable:
            try:
                data = os.read(fd, 65536)
            except OSError as exc:
                if exc.errno in (errno.EIO, errno.EBADF):
                    data = b''
                else:
                    raise
            if fd == 6:
                if data:
                    terminal_buffer.extend(data)
                else:
                    host_input_open = False
            elif fd == 3:
                if data:
                    sideband_buffer.extend(data)
                else:
                    host_sideband_open = False
            elif fd == 5:
                if not data:
                    control_open = False
                else:
                    control_buffer.extend(data)
                    while b'\n' in control_buffer:
                        line, _, rest = control_buffer.partition(b'\n')
                        control_buffer[:] = rest
                        if line[:1] == b'R':
                            try:
                                width, height = map(int, line[1:].split(b',', 1))
                                if 1 <= width <= 1000 and 1 <= height <= 1000:
                                    set_size(master, width, height)
                            except (ValueError, OSError):
                                pass
            elif fd == master:
                if data:
                    write_all(1, data)
                else:
                    master_open = False
                    os.close(master)
            elif fd == sideband_out:
                if data:
                    write_all(4, data)
                else:
                    child_sideband_open = False
                    os.close(sideband_out)
        for fd in writable:
            if fd == master and terminal_buffer:
                count = os.write(master, terminal_buffer[:65536])
                del terminal_buffer[:count]
            elif fd == sideband_in and sideband_buffer:
                count = os.write(sideband_in, sideband_buffer[:65536])
                del sideband_buffer[:count]
        if child_reaped and master_open:
            try:
                os.close(master)
            except OSError:
                pass
            master_open = False
    if child_exit_status is None:
        os.kill(child, signal.SIGTERM)
        _, child_exit_status = os.waitpid(child, 0)
    os.close(sideband_in)
    if os.WIFSIGNALED(child_exit_status):
        child_signal = os.WTERMSIG(child_exit_status)
        signal.signal(child_signal, signal.SIG_DFL)
        os.kill(os.getpid(), child_signal)
    if os.WIFEXITED(child_exit_status):
        sys.exit(os.WEXITSTATUS(child_exit_status))
    sys.exit(1)

if __name__ == '__main__':
    main()
