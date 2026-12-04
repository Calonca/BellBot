"""Exercise the deployed service using a synthetic phrase and private local config."""
import io
import json
import sys
import wave
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

config = json.loads(Path(sys.argv[1]).read_text())
base = config["baseURL"].rstrip("/")
auth = {"X-BellBot-Authorization": "Bearer " + config["token"]}


def request(path, body=None, media=None, authenticated=True):
    headers = dict(auth) if authenticated else {}
    if media:
        headers["Content-Type"] = media
    with urlopen(Request(base + path, body, headers), timeout=45) as response:
        return response.read()


assert json.loads(request("/health", authenticated=False))["status"] == "ok"
try:
    request("/v1/speech/synthesize", b'{}', "application/json", False)
except HTTPError as error:
    assert error.code == 401
else:
    raise AssertionError("Missing token was accepted")

utterance = json.dumps({"text": "Welcome to the hotel. Your room is ready."}).encode()
audio = request("/v1/speech/synthesize", utterance, "application/json")
with wave.open(io.BytesIO(audio)) as wav:
    duration = wav.getnframes() / wav.getframerate()
    assert duration > 1 and wav.getsampwidth() == 2
result = json.loads(request("/v1/speech/transcriptions", audio, "audio/wav"))
words = result["text"].lower()
assert "hotel" in words and "room" in words, result
print(f"Health OK, missing token rejected, WAV {duration:.2f}s, transcript {result['text']!r}")
