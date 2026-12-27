import os
import sys
from pathlib import Path

root = Path(os.environ.get("POCKET_TEST_SANDBOX", ""))
if not (sys.flags.isolated and sys.flags.no_site and os.environ.get("POCKET_ENV") == "test"
        and os.environ.get("POCKET_ISOLATED_MODE") == "1"
        and root.is_absolute() and root.name.startswith("pocket-test-run-")
        and os.environ.get("POCKET_TEST_RUN_ID") == (root / ".pocket-test-owner").read_text()
        and all(Path(os.environ[name]).resolve() == root.resolve()
                for name in ("HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR"))):
    raise SystemExit("TEST_SANDBOX_REQUIRED 请使用 npm run test:favorites")


def deny_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto"):
        raise RuntimeError("TEST_NETWORK_BLOCKED")


sys.addaudithook(deny_network)
