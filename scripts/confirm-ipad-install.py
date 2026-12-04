"""Confirm the signed app's identity and build against the iPad's inventory."""

import json
import plistlib
import subprocess
import sys
import time


def main(device, info_path):
    with open(info_path, "rb") as stream:
        info = plistlib.load(stream)
    bundle_id = info["CFBundleIdentifier"]
    expected_name = info["CFBundleDisplayName"]
    expected_build = str(info["CFBundleVersion"])
    command = [
        "xcrun", "devicectl", "device", "info", "apps", "--device", device,
        "--bundle-id", bundle_id, "--quiet", "--timeout", "15", "--json-output", "-",
    ]
    # CoreDevice can briefly report the previous build after installation succeeds.
    deadline = time.monotonic() + 30
    while True:
        result = subprocess.run(command, stdout=subprocess.PIPE, check=True)
        apps = json.loads(result.stdout)["result"]["apps"]
        app = next((item for item in apps if item["bundleIdentifier"] == bundle_id), None)
        if app and app["name"] == expected_name and str(app["bundleVersion"]) == expected_build:
            print(f"iPad confirms {app['name']} (build {app['bundleVersion']}).")
            return
        if time.monotonic() >= deadline:
            observed = f"{app['name']} (build {app['bundleVersion']})" if app else "no installed app"
            sys.exit(f"Expected {expected_name} (build {expected_build}). The iPad reports {observed} for {bundle_id}.")
        time.sleep(2)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: confirm-ipad-install.py DEVICE_ID APP_INFO_PLIST")
    main(sys.argv[1], sys.argv[2])
