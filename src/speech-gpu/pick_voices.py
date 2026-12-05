"""Download one Piper voice per EU language from rhasspy/piper-voices into $1."""
import json, sys, urllib.parse, urllib.request
from pathlib import Path

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main/"
EU = "bg cs da de el en es et fi fr ga hr hu it lt lv mt nl pl pt ro sk sl sv ca eu gl lb is no nb uk sr".split()
# Native accent: each language is spoken by a voice from its home country (en_GB, not en_US;
# pt_PT, not pt_BR; es_ES, not es_MX; nl_NL, not nl_BE), at the best quality Piper has for it.
HOME = {"en": "GB", "cs": "CZ", "da": "DK", "el": "GR", "et": "EE", "ga": "IE", "sl": "SI", "sv": "SE",
        "uk": "UA", "sr": "RS", "ca": "ES", "eu": "ES", "gl": "ES", "lb": "LU", "nb": "NO", "no": "NO"}
PREFER_VOICE = {"en": "cori", "de": "thorsten", "fr": "siwis", "es": "davefx", "it": "paola", "nl": "mls"}
QUALITY = {"high": 0, "medium": 1, "low": 2, "x_low": 3}

def home(fam):
    return f"{fam}_{HOME.get(fam, fam.upper())}"

voices = json.load(urllib.request.urlopen(BASE + "voices.json"))
best = {}
for key, v in voices.items():
    fam = v["language"]["family"]
    if fam not in EU:
        continue
    score = (0 if v["language"]["code"] == home(fam) else 1,
             0 if PREFER_VOICE.get(fam) == v["name"] else 1,
             QUALITY.get(v["quality"], 9))
    if fam not in best or score < best[fam][0]:
        best[fam] = (score, key, v)

catalog = {}
for fam, (_, key, v) in sorted(best.items()):
    for path in v["files"]:
        if path.endswith((".onnx", ".onnx.json")):
            dest = out / (key + (".onnx.json" if path.endswith(".json") else ".onnx"))
            if not dest.exists():
                urllib.request.urlretrieve(BASE + urllib.parse.quote(path), dest)
    catalog["nb" if fam == "no" else fam] = key
    print(fam, key)
if "nb" in catalog:
    catalog.setdefault("no", catalog["nb"])
(out / "catalog.json").write_text(json.dumps(catalog, indent=1))
