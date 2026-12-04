# Technical report — `project name`, `team name`

A deeper write-up than the README: what you built, how it works, and what the
numbers say.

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

**What the iPad does today.** Reading Alex Morgan's built-in demo passport finds
booking ML-2048. Alex confirms the booking and consents to a TrueDepth scan.
The iPad saves the face template and booking link in its device-only Keychain.
A separate scan opens the local concierge, where Alex can review the stay,
change checkout, or book, change or cancel a car. Each change requires confirmation.
Ending the session or leaving the active app locks the concierge. Anyone can
select the matching demo passport at first enrollment. The later scan establishes
that the person matches whoever enrolled.

**Proposed workflow.** The hotel property management system (PMS) owns the stay
status and room assignment. The following steps describe the target behaviour.
For a hackathon demonstration, use synthetic IDs, a simulated PMS and simulated
room keys. The table uses staff-assisted proof at arrival. The unattended alternative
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

**End of access.** Sign-out or kiosk inactivity closes the session. A room move
revokes access to the old room. A confirmed checkout change updates the key's
expiry. Checkout or cancellation ends the guest's sessions, revokes the stay's
keys and removes its face enrollment and authenticator secret. If the PMS or key system is unavailable,
keep the request pending for staff. Reconcile its recorded outcome before retrying
so a timeout cannot create a second active replacement.

### Proposed hardware, data flow and cost

Reuse the TrueDepth iPad at reception, a guest's existing phone as an offline
authenticator with cloud sync disabled, and a suitable existing Mac on the hotel's local network for
Apertus v1.5 8B. Use a local test ledger to simulate the hotel and key system.
This design adds CHF 0 in hardware purchases **if those devices are already
available and the Mac can run the model**. Measure Mac inference time, staff
minutes per enrollment and the share of returns that require staff. Running
cost and Mac performance for this design have yet to be measured.

Keep camera frames in memory and the stay-bound template on the iPad. Only
the limited text fields needed for reconciliation go to the hotel Mac. Keep
the authenticator secret and codes out of prompts and logs. The demo uses
fictitious, clearly marked specimen documents. Stage the model locally before
the demo. The event also offers Keera for development. Helbling asks teams to
show an on-premises data flow in the technical report. [Basel resources](https://hackapertus.notion.site/basel-resources-tools) · [Helbling deliverables](https://github.com/HackApertus/basel-helbling/blob/main/challenge_description.md#4-outputs--evaluation)

## 3. Use of Apertus

Today the iPad uses a model for concierge requests **after** authentication.
The proposed core AI task is identity-evidence reconciliation **before**
enrollment. On the hotel Mac, Apertus v1.5 8B receives only the specimen ID
fields and the claimed booking's corresponding fields. It classifies the pair
as consistent, conflicting or insufficient and cites the input fields behind
its answer. For example, a reversed name order can still be consistent, while
a different document identifier blocks enrollment. Code validates the output,
enforces exact required identifiers and sends ambiguous or unavailable results
to reception. The model has no key-system tools. An arrival date or fluent
answer supplies context and cannot satisfy the identity check.

The iPad demo currently consumes face anchors from ARKit. The Basel rules
exclude closed runtime models. Before presenting this path as eligible, establish
how the organizers classify that dependency. A candidate alternative is to read
raw depth and use a documented local matcher with deterministic processing or
open weights. That alternative needs implementation and evaluation. [Basel runtime rules](https://hackapertus.notion.site/basel-challenges-model-requirements) · [Apple TrueDepth capture](https://developer.apple.com/documentation/avfoundation/streaming-depth-data-from-the-truedepth-camera)

## 4. Data

What you used, where it came from, and its licence. Flag anything personal or
non-redistributable, and keep it out of the repository (see `.gitignore`).
If data comes from human subjects or contains personal information, describe
how consent was obtained.

## 5. Limitations

The current sample allows anyone to select the matching passport and enroll.
Its fixed head-turn guide and geometry thresholds have no measured physical
false-accept or false-reject rates. Supervised enrollment, phone codes, randomized
prompts, on-premises identity reconciliation and stay-based key authorization
are proposed. The supervised first encounter is an explicit dependency.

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

What a judge needs to get your numbers back: hardware, runtime, seeds, and the
exact commit.


## License

Creative Commons Attribution 4.0 (CC-BY-4.0). All HackApertus projects are open-sourced.

## References
