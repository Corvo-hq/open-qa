"""Install Linux restrictions before replacing this process with Node."""

import ctypes
import errno
import os
import platform
import resource
import signal
import sys


class Filter(ctypes.Structure):
    _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint)]


class Program(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("filters", ctypes.POINTER(Filter))]


def launch():
    architectures = {
        "x86_64": (0xC000003E, [
            41, 42, 53, 62, 200, 234, 86, 88, 265, 266, 425, 426, 427,
            101, 310, 311, 434, 424, 129, 297, 165, 166, 272, 308, 155, 161,
            321, 298, 250, 248, 249, 323, 246, 320, 175, 313, 176, 141,
        ]),
        "aarch64": (0xC00000B7, [
            198, 203, 199, 129, 130, 131, 36, 37, 425, 426, 427,
            117, 270, 271, 434, 424, 138, 240, 40, 39, 97, 268, 41, 51,
            280, 241, 219, 217, 218, 282, 104, 294, 105, 273, 106, 140,
        ]),
    }
    architecture, denied = architectures[platform.machine()]
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024**2, 64 * 1024**2))
    resource.setrlimit(resource.RLIMIT_AS, (2 * 1024**3, 2 * 1024**3))
    libc = ctypes.CDLL(None, use_errno=True)

    def prctl(option, argument):
        if libc.prctl(option, argument, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "Program sandbox setup failed")

    # Unlike an IPC disconnect handler, this also stops a synchronous infinite loop.
    prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
    if os.getppid() != int(sys.argv[1]):
        raise RuntimeError("Program parent exited during sandbox setup")
    prctl(38, 1)  # PR_SET_NO_NEW_PRIVS
    instructions = [
        Filter(0x20, 0, 0, 4),  # seccomp_data.arch
        Filter(0x15, 1, 0, architecture),
        Filter(0x06, 0, 0, 0x80000000),  # kill on an unexpected syscall ABI
        Filter(0x20, 0, 0, 0),  # seccomp_data.nr
    ]
    # Deny sockets, signals, links, io_uring, process inspection, setpriority,
    # mount/umount2/unshare/setns/pivot_root/chroot, kernel instrumentation/keys/
    # modules and cross-process memory access. clone/clone3/execve remain available
    # for Node startup/threads; clone namespace flags are not filtered.
    if platform.machine() == "x86_64":
        instructions += [Filter(0x35, 0, 1, 0x40000000), Filter(0x06, 0, 0, 0x80000000)]
    for syscall in denied:
        instructions += [Filter(0x15, 0, 1, syscall), Filter(0x06, 0, 0, 0x50000 | errno.EPERM)]
    instructions.append(Filter(0x06, 0, 0, 0x7FFF0000))  # SECCOMP_RET_ALLOW
    filters = (Filter * len(instructions))(*instructions)
    program = Program(len(instructions), filters)
    if libc.prctl(22, 2, ctypes.byref(program), 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Program network restrictions unavailable")
    os.execve(sys.argv[2], sys.argv[2:], dict(os.environ))


try:
    launch()
except Exception as error:
    print("Program sandbox unavailable: Linux x86_64/aarch64, Python 3, rlimits and seccomp are required: " + str(error), file=sys.stderr)
    sys.exit(1)
