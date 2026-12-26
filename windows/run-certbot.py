"""Starts certbot for the Windows service. (Named certbot.py it would import itself.)"""

import sys

from certbot import main
from certbot.compat import misc

# Certbot refuses to run without administrator rights on Windows because it needs to create
# symlinks. The installer gives the service account that one right instead.
misc.raise_for_non_administrative_windows_rights = lambda: None

sys.exit(main.main(sys.argv[1:]))
