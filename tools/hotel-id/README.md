# Stage a volunteer ID on the BellBot iPad

Connect and unlock the paired M4 iPad with the BellBot demo app installed. From the repository root on the Mac, run the command below and choose a local still portrait with the volunteer’s permission. Cancel the picker to exit before staging.

```sh
scripts/stage-volunteer-id.sh
```

You can also pass the portrait as a single quoted path. Input images can be up to 32 MiB. The issuer resizes the image to fit within 1024 pixels and accepts a JPEG result of up to 1 MiB. If multiple M4 iPads are connected, set `IPAD_UDID` to the intended device’s UDID.

If Xcode reports developer disk image error 12040, use BellBot’s paired USB app-container access. Set `BELLBOT_TRANSFER=house-arrest` and `IPAD_UDID` when running the same command. Set `BELLBOT_USB_PYTHON` to a Python interpreter with tidevice 0.12.11 available. If tidevice is installed in a separate directory, set `PYTHONPATH` to that directory for this invocation. This mode checks the installed app and both reserved paths before issuing the credential.

The helper creates or reuses the local signing key in `~/Library/Application Support/BellBot Volunteer ID/issuer`. It issues a fresh 24-hour credential for demo booking `ML-2048`. Rerun it with permission when the credential expires.

Inside the BellBot app container, the helper refreshes only `Documents/bellbot-demo-public.key` and `Documents/bellbot-demo-guest.bellbotid`, then reads each back to verify the transfer. The signed ID contains the volunteer portrait. The private key stays on this Mac. An interrupted transfer can be retried with the same issuer. Owner setup in BellBot controls issuer trust. Files sharing is unnecessary.

## Test on the M4 iPad

```mermaid
flowchart TD
    A[Enter booking reference] --> B{Current signed enrollment?}
    B -->|First visit| C[Verify hotel signature, expiry and booking]
    C --> D[Compare the signed photo with the live face during the TrueDepth turn]
    D -->|Match| E[Save stay-specific template and open concierge]
    D -->|Mismatch| F[Keep stay locked]
    B -->|Return visit| G[Capture a fresh TrueDepth turn]
    G -->|Template matches| H[Open existing stay]
    G -->|Mismatch| F
```

Use volunteer A’s existing portrait on the ID. Keep the same ID on the iPad for every attempt. Open the guest tablet, then **Operator setup → Use hotel key staged by USB**. The device owner authenticates once. For an existing test stay, the owner can use **Clear demo enrollment** before testing.

| Presenter | Steps on the guest tablet | Expected outcome |
| --- | --- | --- |
| Volunteer B, first visit | Enter `ML-2048`, present the staged ID, confirm, and perform the guided head turn. | The live face fails the signed portrait match. The concierge stays locked. |
| Volunteer A, first visit | Start a fresh scan with the same ID and complete the turn. | The signed portrait matches. BellBot saves a stay-specific depth template and opens the concierge. |
| Volunteer B, return visit | Lock the concierge, enter `ML-2048` and tap **Verify guest**. | The depth scan fails and the concierge stays locked. |
| Volunteer A, return visit | Enter the same booking and complete **Verify guest**. | TrueDepth opens the existing stay. The ID can stay in Files. |

Record the four pass/fail outcomes without photographing either volunteer. The owner can remove the face template with **Clear demo enrollment**. The staged ID contains A’s portrait and remains in the local app container until removed. The 0.65 portrait threshold and ARKit mesh comparison are prototype choices; the four attempts measure this demonstration only.

## Capture one ordinary guest journey

Use a BellBot build with guest-journey evidence enabled and the paired USB Python setup above. Set `IPAD_UDID` to the connected M4 iPad. Keep this terminal open so all three commands use the same run ID.

```sh
run=$(uuidgen)
"${BELLBOT_USB_PYTHON:-python3}" tools/hotel-id/guest_journey_usb.py "$IPAD_UDID" --arm "$run"
```

On the iPad, enter the ordinary guest gate after arming. Scan the matching card with the rear camera, complete the signed portrait or returning guest face check, speak a question and wait for reply playback to finish. Read progress as often as needed.

```sh
"${BELLBOT_USB_PYTHON:-python3}" tools/hotel-id/guest_journey_usb.py "$IPAD_UDID" --read "$run"
```

`awaiting_gate` means BellBot has yet to start the armed run. `complete` requires all seven stages in order and the matching rear-camera receipt. To finish or abandon this run, close its request. Its receipt remains available by UUID. Each new run needs a fresh UUID.

```sh
"${BELLBOT_USB_PYTHON:-python3}" tools/hotel-id/guest_journey_usb.py "$IPAD_UDID" --close "$run"
```
