"""papr_notify: send papr.notify from a Papr job or backend action.

Same contract as papr.notify in an app's page. The notice is from the app the job
belongs to (its appIds) or the app whose backend action is running; a script can't
pick another app. Declare each kind once in the app's metadata.json:

    "notifications": { "kinds": [
      { "id": "ops.incident", "label": "A production incident", "level": "priority" }
    ] }

then:

    from papr_notify import notify, resolve, people

    # FYI to you; the same key again updates it in place and never pings twice
    notify("export.done", "Saved 1,204 users", key="export")

    # An action item for teammates: stays in their Needs you until the app resolves it
    notify("ops.incident", "SEV2: Cloud Run OOM", key="oom", needs_action=True,
           body="Known cause: memory #708, not released yet", to=[p["userId"] for p in people()])
    resolve("oom")   # the incident cleared: done for you and everyone it reached

Desktop runs only (the notice goes through Papr Work's notification settings). In a
cloud run there is no grant and notify() raises NotifyError. Standard library only.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

__all__ = ["notify", "resolve", "people", "NotifyError"]

DEFAULT_GATEWAY = "http://127.0.0.1:18789"


class NotifyError(RuntimeError):
    def __init__(self, message: str, status: Optional[int] = None):
        super().__init__(message)
        self.status = status


def _call(method: str, path: str, body: Optional[dict] = None, timeout: float = 20.0) -> Dict[str, Any]:
    token = os.environ.get("PAPR_NOTIFY_TOKEN", "").strip()
    if not token:
        raise NotifyError("No notify grant (PAPR_NOTIFY_TOKEN). papr_notify works in desktop runs of a job "
                          "linked to an app, and in the app's backend actions.")
    base = os.environ.get("PAPR_GATEWAY_URL", DEFAULT_GATEWAY).rstrip("/")
    data = json.dumps(body).encode() if body is not None else None
    headers = {"X-Papr-Notify-Token": token}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base}/api/notifications/{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")
        try:
            detail = json.loads(detail).get("error", detail)
        except ValueError:
            pass
        raise NotifyError(f"papr_notify {path} failed ({e.code}): {detail[:500]}", e.code) from None
    except urllib.error.URLError as e:
        raise NotifyError(f"Papr gateway not reachable at {base}: {e.reason}") from None


def notify(
    kind: str,
    title: str,
    *,
    body: Optional[str] = None,
    key: Optional[str] = None,
    level: Optional[str] = None,
    to: Optional[List[str]] = None,
    needs_action: bool = False,
    due: Optional[str] = None,
    actions: Optional[List[Dict[str, str]]] = None,
    for_you: bool = True,
) -> Dict[str, Any]:
    """Send one notice. kind must be declared in metadata.json notifications.kinds.

    key           same key updates the notice in place (default: the title)
    level         "fyi" to send quieter than the declared level (never louder)
    to            teammate user ids (from people()); omit to notify yourself
    needs_action  an action item: stays in Needs you until resolve(key) or done
    due           "YYYY-MM-DD" for an action item
    actions       up to 3 buttons, [{"label": "Approve", "id": "approve"}]
    for_you       False keeps it inside the app (no dot, no desktop notification)
    """
    payload: Dict[str, Any] = {"kind": kind, "title": title, "forYou": for_you}
    for k, v in (("body", body), ("key", key), ("level", level), ("to", to), ("due", due), ("actions", actions)):
        if v is not None:
            payload[k] = v
    if needs_action:
        payload["needsAction"] = True
    return _call("POST", "send", payload)


def resolve(key: str) -> Dict[str, Any]:
    """The app handled an action item: done for you and for every teammate it reached."""
    return _call("POST", "resolve", {"key": key})


def people() -> List[Dict[str, Any]]:
    """Teammates this app can notify: [{userId, name, email, me}]."""
    return _call("GET", "people").get("people", [])
