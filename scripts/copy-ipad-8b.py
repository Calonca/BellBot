#!/usr/bin/env python3
"""Copy the test app's pinned 8B model to BellBot. Requires tidevice==0.12.11."""
import argparse
import hashlib
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import PurePosixPath
from unittest.mock import patch

import tidevice
from tidevice._proto import AFCMode, AFCStatus, LockdownService
from tidevice._sync import Sync

DIRECTORY = PurePosixPath("/Library/Application Support/ApertusWeights")
MODEL = str(DIRECTORY / "apertus-v1.5-8b-bellbot-del2-iq4_xs.gguf")
SIZE = 4464458656
SHA256 = "13e3a18f383a0e62ad7954136f456f4b15104aa5a1c2b9ce1a3fc8b55bcda191"


@contextmanager
def container(device, identifier):
    # Use the existing pairing only. Avoid tidevice's developer-image fallback.
    with device._unsafe_start_service(LockdownService.MobileHouseArrest) as connection:
        response = connection.send_recv_packet({"Command": "VendContainer", "Identifier": identifier})
        if response.get("Status") != "Complete":
            raise RuntimeError(f"{identifier}: {response}")
        yield Sync(connection)


def checked(status):
    if status != AFCStatus.ST_SUCCESS:
        raise RuntimeError(f"iPad file operation failed: {status.name}")


def digest(model_container, path, write=None):
    if model_container.stat(path).st_size != SIZE:
        raise ValueError(f"Unexpected size at {path}")
    total = 0
    hasher = hashlib.sha256()
    for block in model_container.iter_content(path):
        if not block:
            raise IOError("Unexpected end of model")
        hasher.update(block)
        if write:
            write(block)
        previous = total
        total += len(block)
        if previous >> 29 != total >> 29:
            print(f"{'Copied' if write else 'Verified'} {total:,} bytes", flush=True)
    if total != SIZE or hasher.hexdigest() != SHA256:
        raise ValueError(f"Model verification failed at {path}")


def copy(source, target):
    existing, error = target.stat(MODEL, with_error=True)
    if existing:
        digest(target, MODEL)
        return
    if error != AFCStatus.ST_OBJECT_NOT_FOUND:
        checked(error)
    if source.stat(MODEL).st_size != SIZE:
        raise ValueError("Unexpected source model size")
    for folder in (DIRECTORY.parent, DIRECTORY):
        if not target.exists(str(folder)):
            checked(target.mkdir(str(folder)))
    partial = MODEL + "." + uuid.uuid4().hex + ".partial"
    try:
        with target._context_open(partial, AFCMode.O_WRONLY) as handle:
            digest(source, MODEL, lambda block: target._file_write(handle, block))
        digest(target, partial)
        if target.exists(MODEL):
            raise FileExistsError(MODEL)
        checked(target.rename(partial, MODEL))
    finally:
        if target.exists(partial):
            checked(target.remove(partial))


def require_existing_pairing(*args):
    raise RuntimeError("An existing trusted device pairing is required")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("udid")
    parser.add_argument("team", help="Development team suffix for both bundle IDs")
    args = parser.parse_args()
    device = tidevice.Device(args.udid)
    device.pair = device.delete_pair_record = require_existing_pairing
    # Keep tidevice's client TLS material inside a private auto-removed directory.
    with tempfile.TemporaryDirectory() as secure, patch("tidevice._device.get_app_dir", return_value=secure):
        team = args.team.lower()
        with container(device, f"ch.maisonlimmat.apertus8btest.{team}") as source:
            with container(device, f"ch.maisonlimmat.concierge.demo.{team}") as target:
                copy(source, target)
    print(f"Verified BellBot model: {SIZE:,} bytes, SHA-256 {SHA256}")
