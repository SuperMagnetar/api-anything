"""Single-use adapter for flight-cli f61e303, run in its isolated Python 3.12 venv."""

import runpy
import sys
from pathlib import Path
from threading import Lock


def report_hold(result):
    # The pinned client can return an HTTPStatusError instead of raising it.
    response = getattr(result, "response", None)
    if response is None:
        return
    if response.status_code in (401, 403, 429):
        print(response.status_code, file=sys.stderr)
    value = response.headers.get("Retry-After")
    if value:
        from email.utils import parsedate_to_datetime
        from time import time
        from math import ceil
        try:
            delay = int(value) if value.isdecimal() else ceil(parsedate_to_datetime(value).timestamp() - time())
        except (TypeError, ValueError, OverflowError):
            delay = 900
        print("Retry-After:", max(0, delay), file=sys.stderr)


def install_guard(client, stamina, command, adults):
    if command not in ("calendar", "search") or not 1 <= adults <= 9:
        raise ValueError("Unsupported Matrix request")
    name = "calendar" if command == "calendar" else "specificDatesSlice"
    stamina.set_active(False)
    if not hasattr(client, "_CALENDAR_BROWNOUT_RETRIES"):
        raise RuntimeError("Unsupported flight-cli")
    client._CALENDAR_BROWNOUT_RETRIES = 0
    init = client.MatrixClient.__init__
    post = client.MatrixClient._post_once
    slot = Lock()

    def limited(self, *args, **kwargs):
        kwargs.update(rebootstrap=False, impersonate=None, cache_read=False, cache_write=False)
        init(self, *args, **kwargs)

    async def once(self, url, body, *, cache):
        inputs = body["inputs"]
        if (url != client.SEARCH_URL or body["name"] != name
                or inputs["pax"] != {"adults": adults} or inputs["cabin"] != "COACH"
                or inputs.get("currency", "USD") != "USD" or not slot.acquire(False)):
            raise RuntimeError("Matrix request refused")
        # Never release the slot, including on a timeout or a rejected response.
        try:
            result = await post(self, url, body, cache=False)
        except Exception as exc:
            report_hold(exc)
            raise
        report_hold(result)
        return result

    client.MatrixClient.__init__ = limited
    client.MatrixClient._post_once = once


if __name__ == "__main__":
    import stamina
    import flight_cli.client as client

    install_guard(client, stamina, sys.argv[1], int(sys.argv[sys.argv.index("--adults") + 1]))
    sys.argv[0] = str(Path(sys.executable).with_name("flight"))
    runpy.run_path(sys.argv[0], run_name="__main__")
