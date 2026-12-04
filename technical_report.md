# BellBot technical report

- **Challenge partner:** Helbling
- **Challenge:** Apertus Identity Check - Can A Robot Verify Its Guest?
- **Event:** On-site Basel
- **Team:** `team name` — `member`, `member`, `member`
- **Demo:** `link to video`

## 1. Summary

Helbling's slides follow a guest who checks in during the day and later returns to an empty reception desk. The challenge asks a standalone prototype to verify the registered guest before restoring room access. It calls for privacy and low false accepts and rejects across varied conditions. Teams choose the sensors and verification method. The brief gives no numerical error target. [Helbling slides on the Basel Notion page](https://hackapertus.notion.site/basel-challenges-model-requirements#42cb4fec112a80f69deaddc6aac8d692) · [Official Helbling challenge brief](https://github.com/HackApertus/basel-helbling/blob/main/challenge_description.md)

Helbling judges originality and the contribution of Apertus to verification. The Basel rules require Apertus v1.5 8B or 70B to perform the core AI task and limit other runtime models to open weights for supporting tasks. The finals jury also considers technical rigour, running cost, scalability and adoption. Reusing equipment is our design choice. [Basel model rules](https://hackapertus.notion.site/basel-challenges-model-requirements) · [Basel jury criteria](https://hackapertus.notion.site/45ab4fec112a838a9d9d81e52799027f)

## 2. Architecture

### Automated check-in and verified guest access

The guest enters through an interactive Three.js lobby. Tapping the robot’s tablet or **Open guest tablet** opens the full native SwiftUI app in a tablet panel. The guest enters a booking reference from their confirmation. The iPad looks it up in an independent local reservation directory. VisionKit captures a printed specimen page and Vision recognizes its text. BellBot requires a SPECIMEN label and two TD3 machine-readable lines with the fictional issuer UTO. It checks the format, individual and composite check digits, birth date and expiry. The parser retains the guest name and last four document characters for comparison.

A successful document assessment lets the guest review and confirm the stay, then consent to TrueDepth enrollment. The iPad saves the face template and booking link in its device-only Keychain. A separate scan opens the concierge. Guests can review the stay, change checkout or manage a car reservation. Each change requires confirmation. Ending the session or leaving the active app locks the concierge.

**Proposed workflow.** The hotel property management system (PMS) owns the stay
status and room assignment. The following steps describe the target behaviour.
This proposed extension would use synthetic IDs, a simulated PMS and simulated room keys. The table uses staff-assisted proof at arrival. The unattended alternative
verifies a signed reference portrait and compares it with a fresh capture before
enrollment. [Self-service check-in research and guest journeys](docs/self-service-check-in.md)

| Stage | Guest experience | What BellBot checks or records |
| --- | --- | --- |
| 1. Find the arrival | Present a booking reference and test ID. | Find one reservation eligible for check-in. An absent or ambiguous match goes to hotel staff before BellBot reveals room details. |
| 2. Establish who is checking in | At the staffed arrival, present the synthetic ID, review the stay and confirm. | Apertus reconciles the document fields with the booking. Reception independently confirms the person presenting the ID. In the demo, a staff participant knows which consenting volunteer was assigned that test identity. Once both checks pass, record check-in once and retrieve the assigned room. |
| 3. Set up return visits | Opt in, enroll a face and scan an authenticator setup QR with an existing phone. Guests can choose assisted service. | Bind the face template and the time-based one-time password (TOTP) secret to the same guest and stay. Protect the secret locally, hide the QR when setup finishes and confirm setup with one code. An interrupted enrollment requires renewed proof before binding a device. Enrollment leaves the kiosk locked. |
| 4. Verify after hours | Identify the stay, enter the current phone code and follow a fresh, randomly chosen left or right head-turn prompt. | Hotel code checks the one-time code, depth, prompted movement and face match against this guest's template. Re-read the checked-in stay. Only a passing attempt opens this guest's session. Reject reused codes and limit failed attempts across kiosk sessions. A lost phone, declined biometrics or exhausted retries go to staff for independent verification. |
| 5. Manage the stay | Review a checkout change or car request, see its terms, and confirm. | Recheck the stay and proposed change at confirmation. If the booking changed during review, show the new terms and ask again. |
| 6. Manage a room key | Request a first key, report a lost card, or ask to reactivate the card in hand. | Bind a fresh successful verification to this key request. Check the current room assignment and checkout time, then authorize one simulated key operation. For a replacement, revoke the lost card. For reactivation, check that the presented card belongs to the current assignment and is eligible. Show success only after confirmation. |

**Proposed end of access.** Sign-out or kiosk inactivity closes the session. A room move
revokes access to the old room. A confirmed checkout change updates the key's
expiry. Checkout or cancellation ends the guest's sessions, revokes the stay's
keys and removes its face enrollment and authenticator secret. If the PMS or key system is unavailable,
keep the request pending for staff. Reconcile its recorded outcome before retrying
so a timeout cannot create a second active replacement.

### Proposed hardware, data flow and cost

The current check-in runs on one TrueDepth iPad with staged local weights. The proposed phone-code and key-management workflow adds a guest phone and a local test ledger. A hotel-owned Mac could host inference for future kiosks. Such a deployment would send selected text fields across the hotel network and would need its own privacy and latency evaluation. Reusing existing devices could avoid new hardware purchases. Staff time, operating cost and Mac inference latency remain unmeasured. [Helbling deliverables](https://github.com/HackApertus/basel-helbling/blob/main/challenge_description.md#4-outputs--evaluation)

## 3. Use of Apertus

During guest check-in, Apertus v1.5 8B Q4_K_M runs locally on the iPad and compares a fictional passport with an independent demo booking. Its role during check-in is limited to assessing the document evidence. Its inputs are the guest names and masked document endings from the scan and booking. Deterministic code performs the TD3 checks and face matching. A constrained response gives a verdict, issue codes and a short question. BellBot validates that response. Only a consistent assessment, an exact local match and the guest’s explicit confirmation lead to the face-enrollment screen. Guests with an unresolved assessment can retry or seek assistance. This demo checks the agreement of two records. Confirming the identity of the person presenting the passport remains a separate step.

The iPad uses Apple Vision OCR and consumes face anchors from ARKit. The Basel rules
exclude closed runtime models. Before presenting this path as eligible, establish
how the organizers classify these dependencies. A candidate alternative is to read
raw depth and use a documented local matcher with deterministic processing or
open weights. That alternative needs implementation and evaluation. [Basel runtime rules](https://hackapertus.notion.site/basel-challenges-model-requirements) · [Apple TrueDepth capture](https://developer.apple.com/documentation/avfoundation/streaming-depth-data-from-the-truedepth-camera)

## 4. Data

An operator seeds two fictional hotel reservations in Neon and exports the app’s directory before the build. Both the iPad and browser use this snapshot locally. No guest data is sent to Neon. The cards and booking records can be inspected independently. Consenting participants provide the live enrollment and verification scans on the iPad. [Specimen cards](docs/specimen-passports.html) · [Directory snapshot](src/robot-sim/GuestDirectory.json) · [Operator instructions](tools/guest-directory/README.md)

## 5. Limitations

The scanned specimen and reservation can agree even when another person presents the card. TD3 check digits detect transcription errors. Establishing document authenticity and binding a presenter to a trusted portrait require further evidence. The face matcher compares a return scan with whoever enrolled. Its fixed head-turn guide and geometry thresholds have no measured physical false-accept or false-reject rates. Staff-assisted identity proof, phone codes, randomized prompts and stay-based key authorization are proposed extensions.

**Evaluation for the demo.** Set thresholds before testing with consenting
participants held out from calibration. Test a genuine return, a different
person holding the correct phone code, the guest with an invalid or reused
code, a flat photo or screen, and the genuine guest after checkout. Vary lighting
and glasses. Record genuine rejections over genuine attempts, impostor accepts
over impostor attempts, and photo or screen outcomes separately. Log first-try
outcomes, retries, staff referrals and median time to decision alongside trial
and participant counts. Show the face-only and full-flow results separately.
For Apertus, compare its evidence classifications with an exact-field baseline
on labeled consistent, contradictory and incomplete specimen records. Check
that mandatory conflicts always block enrollment. Publish aggregate counts
and synthetic fixtures. These are planned tests, with no measured results yet.

## 6. Reproducibility

For a browser rehearsal, run the following from the repository root.

```sh
cd src/robot-sim
python3 -m http.server 8765 --bind 127.0.0.1
```

Open [the local lobby](http://127.0.0.1:8765/), open the robot’s tablet and enter `ML-2048` (Alex Morgan) or `ML-3176` (Noa Keller). Choose a matching or mismatched specimen. The browser uses fixture comparisons and ends at stay confirmation.

For the native flow, pair a TrueDepth iPad, run `scripts/install-ipad.sh` from the repository root and install the pinned 8B weights via **Operator setup**. Print the specimen cards, open the guest tablet and scan the card for the entered reference. Confirm the stay, enroll with consent, then perform a separate verification scan. Run `swift test` for host-side directory, MRZ and assessment checks. The device UI test uses injected specimens. Physical OCR performance and biometric error rates require separate trials. [Full setup and test commands](README.md#run-on-an-ipad) · [Printable specimens](docs/specimen-passports.html)

## License

Creative Commons Attribution 4.0 (CC-BY-4.0). All HackApertus projects are open-sourced.

## References
