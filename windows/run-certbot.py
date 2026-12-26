"""Starts certbot for the Windows service. (Named certbot.py it would import itself.)

Certbot expects to be run by an administrator on Windows. The service has its own
unprivileged account instead, which needs two adjustments.
"""

import stat
import sys

from certbot import main
from certbot.compat import filesystem, misc

# Certbot asks for administrator rights because it needs to create symlinks. The installer
# gives the service account that one right.
misc.raise_for_non_administrative_windows_rights = lambda: None

# Certbot creates its account key as read-only for the owner, and only then opens it to write
# the key. Administrators always get full access, but any other account is refused. So let the
# owner write every file. The owner could give itself that access anyway, and nobody else gains any.
_generate_dacl = filesystem._generate_dacl


def _generate_owner_writable_dacl(user_sid, mode, mask=None):
    return _generate_dacl(user_sid, mode | stat.S_IWUSR, mask)


filesystem._generate_dacl = _generate_owner_writable_dacl

if __name__ == "__main__":
    sys.exit(main.main(sys.argv[1:]))
