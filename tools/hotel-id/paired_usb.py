"""Probe or refresh the two reserved files on one paired M4 iPad over USB."""
import argparse
from pathlib import Path

import tidevice
from tidevice._proto import AFCStatus
from tidevice._sync import Sync


NAMES = ("bellbot-demo-public.key", "bellbot-demo-guest.bellbotid")


def stage(files, directory):
    if not files.stat("/Documents").is_dir():
        raise ValueError("BellBot Documents is unavailable.")
    for name in NAMES:
        info, error = files.stat("/Documents/" + name, with_error=True)
        if error is not None and error != AFCStatus.ST_OBJECT_NOT_FOUND:
            raise ValueError(f"Unable to check the reserved file {name}: {error}")
        if info and info.st_ifmt != "S_IFREG":
            raise ValueError(f"Reserved path {name} is not a regular file.")
    if directory is None:
        return
    for name in NAMES:
        path = "/Documents/" + name
        data = (directory / name).read_bytes()
        files.push_content(path, data)
        if files.stat(path).st_size != len(data) or files.pull_content(path) != data:
            raise ValueError(f"Readback verification failed for {name}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("udid")
    parser.add_argument("bundle", choices=["ch.maisonlimmat.concierge.demo.4l6u97bvmp"])
    parser.add_argument("directory", type=Path, nargs="?")
    args = parser.parse_args()
    if not any(d.udid == args.udid and d.conn_type == "usb" for d in tidevice.Usbmux().device_list()):
        parser.exit(1, "Connect the selected iPad by USB.\n")
    device = tidevice.Device(args.udid)
    if device.product_type not in {"iPad16,3", "iPad16,4", "iPad16,5", "iPad16,6"}:
        parser.exit(1, "Select a physical M4 iPad.\n")
    # tidevice.start_service retries by mounting a developer image on failure.
    # Start the paired service directly so this route never requests that mount.
    with device._unsafe_start_service("com.apple.mobile.house_arrest") as connection:
        connection.send_packet({"Command": "VendContainer", "Identifier": args.bundle})
        reply = connection.recv_packet()
        if reply.get("Status") != "Complete":
            parser.exit(1, f"BellBot app-container access failed: {reply.get('Error', 'unknown error')}.\n")
        stage(Sync(connection), args.directory)


if __name__ == "__main__":
    main()
