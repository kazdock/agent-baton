"""Tie a new adapter process group to the host even when the host is killed."""

import os
import signal
import sys

# Fork before exec, from a fresh single-threaded interpreter. Keep the group
# leader as the adapter so the host can still wait for it and see its status.
fd = int(sys.argv[1])
if os.fork() == 0:
    for stream in (0, 1, 2):
        os.close(stream)
    try:
        os.read(fd, 1)  # Only the host owns a write end. EOF also covers SIGKILL.
    finally:
        os.killpg(0, signal.SIGKILL)

os.close(fd)
os.execv(sys.argv[2], sys.argv[2:])
