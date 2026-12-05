# BellBot speech

The iPad transcribes on device with Parakeet Ultra (FluidAudio, downloaded after launch; voice input is off until it arrives) and speaks with Kokoro. This optional private server runs faster-whisper tiny.en on CPU and returns English PCM16 WAV from eSpeak NG when a guest selects the hotel speech service.

| Request | Input | Result |
| --- | --- | --- |
| `GET /health` | Public | `{"status":"ok"}` after the model loads |
| `POST /v1/speech/transcriptions` | Raw `audio/wav`, PCM16, mono or stereo, 8–48 kHz, up to 30 seconds | `{"text":"…"}` |
| `POST /v1/speech/synthesize` | `application/json`, e.g. `{"text":"Welcome to the hotel."}`, up to 1,000 characters | `audio/wav` |

Both POST routes require a bearer token. Set `X-BellBot-Authorization: Bearer <token>` on Daytona preview requests. The service also accepts standard `Authorization` on a direct connection. Missing or incorrect credentials return 401. Concurrent speech requests return 429. The service processes audio in memory and removes the temporary synthesis file after each request.

## Daytona deployment

The optional demo sandbox is named `bellbot-speech`. Use the operator’s Daytona account to find its ID. It pauses after 30 idle minutes or four hours of runtime. Resume it with `daytona sandbox resume "$sandbox_id"` when paused. After a full stop, start the sandbox and run the launch command below.

To provision a new deployment, create a persistent default Linux sandbox with one core and 2 GiB RAM. Assign its ID to `sandbox_id`. Run from the repository root.

```sh
daytona sandbox cp -r src/speech "$sandbox_id:/opt/bellbot/app"
daytona sandbox exec "$sandbox_id" -- sh /opt/bellbot/app/install.sh
daytona sandbox exec "$sandbox_id" -- sh -c 'umask 077; nohup sh /opt/bellbot/app/run.sh </dev/null >/opt/bellbot/service.log 2>&1 &'
daytona sandbox port expose "$sandbox_id" 8080 --public
```

Copy the preview's HTTPS base URL and the sandbox's private token into the ignored local `.build-wayfinder/speech-config.json` using mode 0600. Its fields are `baseURL` and `token`. The server keeps its credential in `/opt/bellbot/token`. The public health route carries no audio or guest information.

Run the end-to-end smoke check with a Python interpreter that supports HTTPS. It checks the health route, verifies unauthorized requests are rejected, synthesizes a hotel greeting and sends the WAV through Whisper.

```sh
/usr/bin/python3 src/speech/check.py .build-wayfinder/speech-config.json
```
