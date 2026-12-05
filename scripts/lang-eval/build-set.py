#!/usr/bin/env python3
"""Build the language-ID evaluation set: labelled 16 kHz mono clips in en/it/fr/de (+ Swiss German) and a manifest.

    python3 scripts/lang-eval/build-set.py --out .build-voice/lang-eval [--tts http://127.0.0.1:8815/api/tts]
        [--gsw <dir with the Swiss German example wavs>] [--guest <audio-debug dir>]

Sources (all kept local in the git-ignored --out, never committed):
  minds14   PolyAI/minds14 (CC-BY-4.0): real callers' spoken requests, 8 kHz phone audio, en-US/GB/AU, fr-FR, it-IT, de-DE.
  mls       facebook/multilingual_librispeech (CC-BY-4.0) test: read speech, it/fr/de.
  gsw       Swiss German examples from Flurin17's model card (MIT), the clips the German agent used (#185).
  tts       short and one- or two-word turns, voiced by the twin (Kokoro en/fr/it, Piper de): the hard case.
  guest     ?audiodebug=1 guest turns (guest-*.wav, #195), labelled by a guest-labels.json next to them.
Clips come through the datasets-server rows API (one clip per request, no multi-GB shards).
manifest.jsonl: {"id", "file", "lang" (en/it/fr/de; gsw clips are lang de, dialect gsw), "text", "source", "short"}.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

ROWS = "https://datasets-server.huggingface.co/rows?dataset=%s&config=%s&split=%s&offset=%d&length=%d"

MINDS = [("en-US", "en", 8), ("en-GB", "en", 6), ("en-AU", "en", 6), ("fr-FR", "fr", 20), ("it-IT", "it", 20),
         ("de-DE", "de", 20)]
MLS = [("italian", "it", 6), ("french", "fr", 6), ("german", "de", 6)]
GSW = {"zh": "Es folgten noch zwei weitere Einsätze.", "be": "Sie sind heute eher die Ausnahme.",
       "vs": "Ist das nicht das gleiche?", "gr": "Die Lokomotiven hatten eine Handbremse.",
       "sg": "Sie tragen alle auch ein Amtswappen.",
       "bl": "Die Feierlichkeiten des Schützenfestes können mehrere Tage andauern.",
       "lu": "Haltestellen gab es damals noch nicht.", "ag": "Sie hatten fünf Kinder.",
       "ok-tense-vs": "Die Mitarbeiter bekamen ihre Kündigung.",
       "ok-compound-zg": "Kurz darauf unterzeichnete Robinson einen neuen Drei-Jahres-Vertrag.",
       "ok-erstmals-sh": "Dabei wurde auch die Burg erstmals genannt.",
       "ok-das-ag": "Das Parlament muss dies aus eigener Sicht tun.", "silence": "Warum, Herr Kommissar?"}
# Short turns: what a guest says between requests, plus the live misfires ("The franchise", "Come", "Merci").
SHORT = {
    "en": ["Yes.", "Thanks.", "Okay.", "Hello?", "The franchise.", "Sounds good.", "Thank you.", "Sorry?", "Great.",
           "Goodbye.", "What time?", "Perfect, thanks."],
    "it": ["Come?", "Grazie.", "Sì, grazie.", "Perfetto.", "Ciao.", "Buonasera.", "Va bene.", "Scusi?", "Prego.",
           "Quanto costa?", "La prima di sinistra.", "Allora, guarda."],
    "fr": ["Merci.", "Oui.", "D'accord.", "Bonjour.", "Pardon?", "Très bien.", "Merci beaucoup.", "Bonsoir.",
           "S'il vous plaît.", "Combien?", "Merci, au revoir.", "C'est parfait."],
    "de": ["Ja.", "Danke.", "Genau.", "Bitte.", "Hallo?", "Gut.", "Danke schön.", "Wie bitte?", "Tschüss.",
           "Alles klar.", "Wo genau?", "Super, danke."],
}
LONG = {
    "en": ["Could you tell me where the nearest pharmacy is?", "I would like a taxi to the airport tomorrow morning.",
           "Is breakfast included in my room rate?"],
    "it": ["Mi può dire dove si trova la farmacia più vicina?", "Vorrei un taxi per l'aeroporto domani mattina.",
           "La colazione è compresa nel prezzo della camera?"],
    "fr": ["Pouvez-vous me dire où se trouve la pharmacie la plus proche ?",
           "Je voudrais un taxi pour l'aéroport demain matin.", "Le petit-déjeuner est-il compris dans le prix ?"],
    "de": ["Können Sie mir sagen, wo die nächste Apotheke ist?", "Ich möchte morgen früh ein Taxi zum Flughafen.",
           "Ist das Frühstück im Zimmerpreis inbegriffen?"],
}


def get_json(url):
    for attempt in range(6):  # the rows API rate-limits (429): back off and retry
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 5:
                raise
            time.sleep(10 * (attempt + 1))


def to16k(src_bytes, dest, suffix):
    with tempfile.NamedTemporaryFile(suffix=suffix) as f:
        f.write(src_bytes)
        f.flush()
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", f.name, "-ac", "1", "-ar", "16000",
                        "-c:a", "pcm_s16le", dest], check=True, timeout=60)


def fetch(url):
    with urllib.request.urlopen(url, timeout=120) as r:
        return r.read()


def rows(ds, cfg, split, n):
    total = get_json(ROWS % (urllib.parse.quote(ds, safe=""), cfg, split, 0, 1)).get("num_rows_total") or n
    out = []
    for chunk in range(2):  # two stretches of the split, so the clips come from more than one intent or book
        k = n // 2 + (n % 2 if chunk == 0 else 0)
        offset = (total * (2 * chunk + 1)) // 4
        d = get_json(ROWS % (urllib.parse.quote(ds, safe=""), cfg, split, offset, k))
        out += [r["row"] for r in d.get("rows", [])]
        time.sleep(2)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--tts", default="http://127.0.0.1:8815/api/tts")
    ap.add_argument("--gsw", default="")
    ap.add_argument("--guest", default="")
    ap.add_argument("--skip", default="", help="comma-separated sources to skip")
    a = ap.parse_args()
    skip = set(filter(None, a.skip.split(",")))
    clips = os.path.join(a.out, "clips")
    os.makedirs(clips, exist_ok=True)
    man_path = os.path.join(a.out, "manifest.jsonl")
    have = {}
    if os.path.exists(man_path):
        for line in open(man_path, encoding="utf-8"):
            e = json.loads(line)
            have[e["id"]] = e
    items = dict(have)

    def add(id_, lang, text, source, short, make, dialect=""):
        dest = os.path.join(clips, id_ + ".wav")
        if id_ not in items or not os.path.exists(dest):
            try:
                make(dest)
            except Exception as e:  # one bad clip never stops the set
                print("skip %s: %s" % (id_, e), file=sys.stderr)
                return
        items[id_] = {"id": id_, "file": "clips/" + id_ + ".wav", "lang": lang, "text": text, "source": source,
                      "short": short, **({"dialect": dialect} if dialect else {})}

    if "minds14" not in skip:
        for cfg, lang, n in MINDS:
            for i, r in enumerate(rows("PolyAI/minds14", cfg, "train", n)):
                src = r["audio"][0]["src"]
                add("minds14-%s-%02d" % (cfg, i), lang, r["transcription"], "minds14", False,
                    lambda d, s=src: to16k(fetch(s), d, ".wav"))
    if "mls" not in skip:
        for cfg, lang, n in MLS:
            for i, r in enumerate(rows("facebook/multilingual_librispeech", cfg, "test", n)):
                src = r["audio"][0]["src"]
                add("mls-%s-%02d" % (lang, i), lang, r["transcript"], "mls", False,
                    lambda d, s=src: to16k(fetch(s), d, ".opus"))
    if a.gsw and "gsw" not in skip:
        for name, ref in GSW.items():
            p = os.path.join(a.gsw, name + ".wav")
            if os.path.exists(p):
                add("gsw-" + name, "de", ref, "gsw", False, lambda d, p=p: to16k(open(p, "rb").read(), d, ".wav"),
                    dialect="gsw")
    if "tts" not in skip:
        for kind, table in (("short", SHORT), ("long", LONG)):
            for lang, lines in table.items():
                for i, text in enumerate(lines):
                    def synth(d, text=text, lang=lang):
                        req = urllib.request.Request(a.tts, data=json.dumps({"text": text, "lang": lang}).encode(),
                                                     headers={"Content-Type": "application/json"})
                        to16k(urllib.request.urlopen(req, timeout=60).read(), d, ".wav")
                    add("tts-%s-%s-%02d" % (kind, lang, i), lang, text, "tts", kind == "short", synth)
    if a.guest and "guest" not in skip:
        labels_path = os.path.join(a.guest, "guest-labels.json")
        labels = json.load(open(labels_path, encoding="utf-8")) if os.path.exists(labels_path) else {}
        for name, lab in labels.items():
            p = os.path.join(a.guest, name)
            if os.path.exists(p):
                add("guest-" + name[:-4], lab["lang"], lab.get("text", ""), "guest",
                    len(lab.get("text", "").split()) <= 2, lambda d, p=p: shutil.copyfile(p, d),
                    dialect=lab.get("dialect", ""))
    with open(man_path + ".part", "w", encoding="utf-8") as f:
        for e in sorted(items.values(), key=lambda e: e["id"]):
            f.write(json.dumps(e, ensure_ascii=False) + "\n")
    os.replace(man_path + ".part", man_path)
    count = {}
    for e in items.values():
        k = e["lang"] + ("-gsw" if e.get("dialect") else "") + ("-short" if e["short"] else "")
        count[k] = count.get(k, 0) + 1
    print(json.dumps(dict(sorted(count.items())), indent=None), "total", len(items))


if __name__ == "__main__":
    main()
