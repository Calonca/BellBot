# Signed arrival integration check

Run `Tests/SignedArrivalChecks/run.sh` on a Mac with Xcode. The check issues a synthetic hotel ID with a fresh temporary issuer key, verifies its signature and booking, and compares its portrait with each presenter using the app's bundled face model. Both presenters use the same credential bytes.

The check passes each model decision to the same enrollment gate as the kiosk. A matching presenter must enroll and pass a subsequent depth verification for the signed stay. A different presenter must be refused at enrollment. The depth checks use controlled mesh coordinates and exercise the gate's decision logic. A physical iPad session is needed to test camera capture, the head turn and live depth.

On December 4, 2026, the signed-portrait check on macOS measured a cosine similarity of 0.9114 for subject A's second view and 0.0031 for subject B. With the model's 0.65 cutoff, A enrolled and B was refused. A's persisted enrollment passed the return check. Different return geometry, an expired credential and a rotated issuer key each kept the stay locked.

## Demo thresholds

The front-camera demo keeps the existing 0.65 acceptance threshold and uses 0.30 as its lower cutoff. These operating points belong to the bundled demo embedder. A score between them or an image that fails quality checks prompts another attempt. A good-quality score at or below the lower cutoff refers the stay to reception immediately. The two synthetic identities exercise the decision paths; population error rates require separate measurement.

## Fixture provenance

The three 440 × 440 JPEGs were created for this repository using OpenAI's built-in image generation on December 4, 2026. Both people are fictional. No guest photographs or identity documents were used.

| File | Generation brief |
| --- | --- |
| `Fixtures/subject-a-passport.jpg` | Create a straight-on, neutrally lit studio portrait of a fictional woman in her forties with brown skin, a gently squared chin and short curly dark hair. Show her head and shoulders against a plain gray wall. |
| `Fixtures/subject-a-presenter.jpg` | Use the generated studio portrait as a character reference for a separate view of the same woman at a hotel desk. Change her pose to a slight head turn, give her a small smile and a blue sweater, and light her from the lobby. |
| `Fixtures/subject-b-presenter.jpg` | Create an independent head-and-shoulders portrait of a fictional older man with fair skin, short reddish-gray hair and a full gray moustache in soft indoor light. |
