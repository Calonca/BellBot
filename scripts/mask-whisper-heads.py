#!/usr/bin/env python3
"""Zero chosen decoder attention heads in a whisper.cpp model file, and prove the cut is exact.

The shipped Models/ggml-tiny.en-q5_1.bin is the legacy whisper.cpp "ggml" container (magic 0x67676d6c), not GGUF,
so gguf-py cannot open it. This script parses that container exactly as src/whisper.cpp (v1.8.2) whisper_model_load
reads it: 11 int32 hparams, mel filters, vocab, then tensors (n_dims, name_len, ttype, ne[], name, raw data).

A head h of an attention block with head_dim d = n_text_state / n_text_head feeds input columns [h*d, (h+1)*d) of
decoder.blocks.L.attn.out.weight (self) or decoder.blocks.L.cross_attn.out.weight (cross). In ggml that tensor has
ne0 = n_state (input, contiguous) and ne1 = n_state (output rows), so the head is a contiguous run of d values in
every row. q5_1 packs 32 values per 24-byte block {f16 d, f16 m, u32 qh, u8 qs[16]} with y = q*d + m; writing all
24 bytes to zero makes the block dequantise to exactly 0.0. d must be a multiple of 32 or the script refuses.

Usage:
  mask-whisper-heads.py IN OUT --head self:L:H [--head cross:L:H ...]
  mask-whisper-heads.py IN --list
"""
import argparse, hashlib, struct, sys

QK = 32
TYPES = {0: ("f32", 1, 4), 1: ("f16", 1, 2), 7: ("q5_1", 32, 24)}  # ggml type -> (name, block elems, block bytes)
HPARAMS = ("n_vocab", "n_audio_ctx", "n_audio_state", "n_audio_head", "n_audio_layer",
           "n_text_ctx", "n_text_state", "n_text_head", "n_text_layer", "n_mels", "ftype")


def parse(buf):
    off = 0
    def rd(fmt):
        nonlocal off
        v = struct.unpack_from(fmt, buf, off); off += struct.calcsize(fmt); return v
    (magic,) = rd("<I")
    if magic != 0x67676D6C:
        sys.exit(f"STOP: magic {magic:#x} is not the legacy whisper ggml container")
    hp = dict(zip(HPARAMS, rd("<11i")))
    n_mel, n_fft = rd("<2i"); off += 4 * n_mel * n_fft
    (n_vocab,) = rd("<i")
    for _ in range(n_vocab):
        (ln,) = rd("<i"); off += ln
    tensors = {}
    while off < len(buf):
        n_dims, name_len, ttype = rd("<3i")
        ne = list(rd(f"<{n_dims}i"))
        name = buf[off:off + name_len].decode(); off += name_len
        if ttype not in TYPES and ttype not in (2, 3, 6, 8):
            sys.exit(f"STOP: {name} has ggml type {ttype}, unknown to this script")
        n = 1
        for x in ne: n *= x
        blk, bsz = TYPES.get(ttype, (None, 32, {2: 18, 3: 20, 6: 22, 8: 34}.get(ttype)))[1:]
        nbytes = n // blk * bsz
        tensors[name] = dict(ne=ne, ttype=ttype, off=off, nbytes=nbytes)
        off += nbytes
    if off != len(buf):
        sys.exit(f"STOP: parse ended at {off}, file is {len(buf)} bytes")
    return hp, tensors


def half(b):
    return struct.unpack("<e", b)[0]


def dequant(buf, t):
    """Full dequantisation of one tensor to a flat Python list (row-major, ne0 fastest)."""
    name, blk, bsz = TYPES[t["ttype"]]
    raw = buf[t["off"]:t["off"] + t["nbytes"]]
    if name == "f32":
        return list(struct.unpack(f"<{len(raw)//4}f", raw))
    if name == "f16":
        return list(struct.unpack(f"<{len(raw)//2}e", raw))
    out = []
    for b in range(0, len(raw), 24):
        d, m = struct.unpack_from("<ee", raw, b)
        (qh,) = struct.unpack_from("<I", raw, b + 4)
        qs = raw[b + 8:b + 24]
        lo, hi = [0.0] * 16, [0.0] * 16
        for j in range(16):
            x0 = (qs[j] & 0x0F) | (((qh >> j) << 4) & 0x10)
            x1 = (qs[j] >> 4) | ((qh >> (j + 12)) & 0x10)
            lo[j] = x0 * d + m; hi[j] = x1 * d + m
        out.extend(lo); out.extend(hi)
    return out


def zero_columns(buf, t, c0, c1):
    name, blk, bsz = TYPES[t["ttype"]]
    ne0, ne1 = t["ne"][0], t["ne"][1]
    if c0 % blk or c1 % blk:
        sys.exit(f"STOP: columns [{c0},{c1}) are not aligned to the {name} block size {blk}")
    row_bytes = ne0 // blk * bsz
    for r in range(ne1):
        a = t["off"] + r * row_bytes + c0 // blk * bsz
        b = t["off"] + r * row_bytes + c1 // blk * bsz
        buf[a:b] = bytes(b - a)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src"); ap.add_argument("dst", nargs="?")
    ap.add_argument("--head", action="append", default=[], help="self:L:H or cross:L:H")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args()
    buf = bytearray(open(a.src, "rb").read())
    hp, tensors = parse(buf)
    n_state, n_head, n_layer = hp["n_text_state"], hp["n_text_head"], hp["n_text_layer"]
    if n_state % n_head:
        sys.exit("STOP: n_text_state is not divisible by n_text_head")
    d = n_state // n_head
    if a.list or not a.dst:
        print("hparams:", hp, f"head_dim={d}")
        for k, t in tensors.items():
            if k.startswith("decoder."):
                print(f"  {k:45s} {TYPES.get(t['ttype'], ('type%d' % t['ttype'],))[0]:5s} ne={t['ne']}")
        return
    plan = {}
    for spec in a.head:
        kind, L, H = spec.split(":"); L, H = int(L), int(H)
        if kind not in ("self", "cross") or not (0 <= L < n_layer and 0 <= H < n_head):
            sys.exit(f"STOP: bad head {spec}; this model has {n_layer} decoder layers x {n_head} heads")
        tname = f"decoder.blocks.{L}.{'attn' if kind == 'self' else 'cross_attn'}.out.weight"
        t = tensors[tname]
        if t["ne"][:2] != [n_state, n_state]:
            sys.exit(f"STOP: {tname} shape {t['ne']} != [{n_state},{n_state}]")
        plan.setdefault(tname, []).append((H * d, (H + 1) * d))
    before = {k: dequant(buf, tensors[k]) for k in plan}
    for k, spans in plan.items():
        for c0, c1 in spans:
            zero_columns(buf, tensors[k], c0, c1)
    for k, spans in plan.items():
        t = tensors[k]; ne0 = t["ne"][0]
        after = dequant(buf, t)
        masked = lambda i: any(c0 <= i % ne0 < c1 for c0, c1 in spans)
        nz = sum(1 for i, v in enumerate(after) if masked(i) and v != 0.0)
        diff = max((abs(v - before[k][i]) for i, v in enumerate(after) if not masked(i)), default=0.0)
        was = max(abs(v) for i, v in enumerate(before[k]) if masked(i))
        print(f"{k} [{TYPES[t['ttype']][0]}] cols {spans}: max|before| in mask={was:.4g}, "
              f"nonzero in mask after={nz}, max|diff| outside mask={diff}")
        if nz or diff != 0.0:
            sys.exit("STOP: verification failed")
    open(a.dst, "wb").write(buf)
    parse(buf)  # still a well-formed container
    print(f"wrote {a.dst} {len(buf)} bytes sha256={hashlib.sha256(buf).hexdigest()}")


if __name__ == "__main__":
    main()
