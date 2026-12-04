"""Arm, inspect, or close one BellBot guest-journey request on a paired USB iPad."""
import argparse
import fcntl
import json
import re
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from tidevice import Device, Usbmux
from tidevice._proto import AFCStatus
from tidevice._sync import Sync

BUNDLE = "ch.maisonlimmat.concierge.demo.4l6u97bvmp"
REQUEST = "/Documents/guest-journey-request.txt"
STAGES = (
    ("gateOpened",), ("rearCameraMatched",), ("signedPortraitEnrolled", "returningGuestVerified"),
    ("conciergeUnlocked",), ("microphoneStarted",), ("transcriptReady",), ("replyPlaybackFinished",),
)


class Refused(Exception):
    """A fixed public status that is safe to print."""


def canonical(value):
    result = str(UUID(value)).upper()
    if result != value.upper():
        raise ValueError()
    return result


def read_file(files, path, limit):
    info, error = files.stat(path, with_error=True)
    if error == AFCStatus.ST_OBJECT_NOT_FOUND:
        return None
    if error or not info or info.st_ifmt != "S_IFREG" or not 0 < info.st_size <= limit:
        raise Refused("invalid_file")
    data = files.pull_content(path)
    if not 0 < len(data) <= limit:
        raise Refused("invalid_file")
    return data


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", value):
        raise Refused("invalid_receipt")
    datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    return value


def inspect(files, receipt):
    events = json.loads(receipt)
    if not isinstance(events, list) or not 1 <= len(events) <= len(STAGES):
        raise Refused("invalid_receipt")
    verified = []
    for allowed, event in zip(STAGES, events):
        stage = event["stage"]
        if stage not in allowed:
            raise Refused("invalid_receipt")
        when = timestamp(event["time"])
        if verified and verified[-1]["time"] > when:
            raise Refused("invalid_receipt")
        item = {"stage": stage, "time": when}
        if stage == "rearCameraMatched":
            attempt = canonical(event["cameraAttemptID"])
            data = read_file(files, f"/Documents/rear-camera-{attempt}.json", 2048)
            if data is None:
                raise Refused("camera_receipt_missing")
            camera = json.loads(data)
            camera_time = timestamp(camera["date"])
            if (camera["source"] != "rear_camera" or camera["status"] != "read" or
                    camera["bookingMatch"] is not True or not verified[0]["time"] <= camera_time <= when):
                raise Refused("invalid_camera_evidence")
            item.update(cameraAttemptID=attempt, cameraTime=camera_time)
        verified.append(item)
    return {"status": "complete" if len(events) == len(STAGES) else "in_progress", "events": verified}


def operate(files, action, run):
    receipt = None
    if action != "close":
        receipt = read_file(files, f"/Documents/guest-journey-{run}.json", 4096)
    if action == "read" and receipt is not None:
        return inspect(files, receipt)
    data = read_file(files, REQUEST, 64)
    owner = canonical(data.decode("ascii").strip()) if data is not None else None
    if action == "read":
        return {"status": "awaiting_gate" if owner == run else "no_receipt"}
    if owner is not None and owner != run:
        raise Refused("different_request_is_armed")
    if action == "close":
        if owner == run and files.remove(REQUEST) != AFCStatus.ST_SUCCESS:
            raise Refused("close_failed")
        if read_file(files, REQUEST, 64) is not None:
            raise Refused("close_failed")
        return {"status": "closed"}
    if receipt is not None:
        raise Refused("use_fresh_uuid")
    if owner is None:
        files.push_content(REQUEST, run.encode("ascii"))
    if canonical(read_file(files, REQUEST, 64).decode("ascii").strip()) != run:
        raise Refused("arm_failed")
    return {"status": "armed"}


def refuse_pairing(*args, **kwargs):
    raise Refused("existing_pairing_required")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("udid")
    group = parser.add_mutually_exclusive_group(required=True)
    for name in ("arm", "read", "close"):
        group.add_argument("--" + name, type=canonical, metavar="UUID")
    args = parser.parse_args()
    action = next(name for name in ("arm", "read", "close") if getattr(args, name))
    run = getattr(args, action)
    try:
        if not any(d.udid == args.udid and d.conn_type == "usb" for d in Usbmux().device_list()):
            raise Refused("usb_unavailable")
        device = Device(args.udid)
        device.pair = device.delete_pair_record = refuse_pairing
        # Serialize this operator's CLI invocations before checking request ownership.
        lock_path = Path(tempfile.gettempdir()) / "bellbot-guest-journey-usb.lock"
        with lock_path.open("a") as lock, tempfile.TemporaryDirectory() as private, patch(
            "tidevice._device.get_app_dir", return_value=private
        ):
            fcntl.flock(lock, fcntl.LOCK_EX)
            if device.product_type not in {"iPad16,3", "iPad16,4", "iPad16,5", "iPad16,6"}:
                raise Refused("select_m4_ipad")
            with device._unsafe_start_service("com.apple.mobile.house_arrest") as connection:
                reply = connection.send_recv_packet({"Command": "VendContainer", "Identifier": BUNDLE})
                if reply.get("Status") != "Complete":
                    raise Refused("container_unavailable")
                result = operate(Sync(connection), action, run)
    except Refused as error:
        print(json.dumps({"status": str(error)}))
        return 1
    except Exception:
        print('{"status":"verification_failed"}')
        return 1
    print(json.dumps({"run": run, **result}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
