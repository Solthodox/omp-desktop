import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

child = -1
master = -1
terminate_at = None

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

def main():
    global child, master, terminate_at
    executable, cwd = sys.argv[1], sys.argv[2]
    rows, cols = int(sys.argv[3]), int(sys.argv[4])
    args = json.loads(sys.argv[5])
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
