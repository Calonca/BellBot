#!/usr/bin/env python3
"""Rebuild Apertus v1.5 8B BellBot Deletion-Tuned GGUFs (IQ3_M & IQ4_XS) from the pinned base model
and the official Deletion Tuning (arXiv:2611.10866) save_mask() directory (config.json + model.safetensors).

Usage:
  python3 rebuild.py [--only-iq4] [--mask-dir .] [--out-dir ..] [--work-dir /tmp/bellbot-del2-rebuild]

Uses apertus-v1.5-8b-bellbot-del2-imatrix.gguf (saved next to the mask) by default for exact bit-for-bit
SHA-256 reproduction, or pass --imatrix ../apertus-v1.5-8b-hotel-imatrix.gguf.
"""
import argparse, hashlib, json, os, pathlib, shutil, subprocess, sys
import numpy as np
import torch
import zstandard
from huggingface_hub import snapshot_download
from safetensors import safe_open
from safetensors.torch import load_file
from transformers import AutoModelForCausalLM, AutoTokenizer

HERE = pathlib.Path(__file__).resolve().parent
BASE_MODEL = "andreasmartin/apertus-v1.5-8b-text-mlx-fp16"
BASE_REVISION = "1e06aa15e34b8135b75d5296c3bd2c3ecbb9debd"  # 2026-08-16T20:01:24Z
LLAMA_TAG = "b12977"
DEL2_IMATRIX = HERE / "apertus-v1.5-8b-bellbot-del2-imatrix.gguf"
HOTEL_IMATRIX = DEL2_IMATRIX
DEFAULT_MANIFEST = HERE / "manifest.json"
DEFAULT_CHAT_TEMPLATE = HERE / "chat_template.jinja"
DEFAULT_LLAMA_BIN = pathlib.Path(os.environ.get("LLAMA_BIN", f"llama-{LLAMA_TAG}"))


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(8 * 1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def run(cmd: list[str], env=None):
    print("+", " ".join(str(c) for c in cmd), flush=True)
    subprocess.run(cmd, check=True, env=env)


def restore_xielu_alphas(model, cache_dir: pathlib.Path):
    """Restore 0-D scalar alpha_p/alpha_n tensors from MLX-exported safetensors into (1,) parameters."""
    params = dict(model.named_parameters())
    restored = 0
    for sf in sorted(cache_dir.glob("*.safetensors")):
        with safe_open(str(sf), framework="pt", device="cpu") as f:
            for k in f.keys():
                if k.endswith(".mlp.act_fn.alpha_p") or k.endswith(".mlp.act_fn.alpha_n"):
                    p = params[k]
                    t = f.get_tensor(k).reshape(p.shape).to(device=p.device, dtype=p.dtype)
                    with torch.no_grad():
                        p.copy_(t)
                    restored += 1
    assert restored == 64, f"Expected 64 xIELU alpha tensors, restored {restored}"


def load_mask(mask_dir: pathlib.Path) -> dict[str, torch.Tensor]:
    """Load official agentic-learning-ai-lab/deleting-weights save_mask() output (packbits_zstd)."""
    cfg_path = mask_dir / "config.json"
    sf_path = mask_dir / "model.safetensors"
    if not cfg_path.exists() or not sf_path.exists():
        raise FileNotFoundError(f"Expected config.json and model.safetensors in {mask_dir}")
    fmt = json.loads(cfg_path.read_text(encoding="utf-8"))["format"]
    assert fmt == "packbits_zstd", f"Unsupported mask format {fmt!r}"
    tensors = load_file(str(sf_path), device="cpu")
    dctx = zstandard.ZstdDecompressor()
    masks = {}
    for key in tensors:
        if not key.endswith(".shape"):
            continue
        name = key[: -len(".shape")]
        shape = tuple(tensors[key].tolist())
        numel = int(np.prod(shape))
        packed = np.frombuffer(dctx.decompress(tensors[f"{name}.packed"].numpy().tobytes()), dtype=np.uint8)
        masks[name] = torch.from_numpy(np.unpackbits(packed)[:numel].astype(bool)).reshape(shape)
    return masks


@torch.no_grad()
def apply_mask(model: torch.nn.Module, masks: dict[str, torch.Tensor]) -> tuple[int, int]:
    """Zero deleted weights in place and return (deleted_count, target_count)."""
    params = dict(model.named_parameters())
    missing = sorted(set(masks) - set(params))
    assert not missing, f"Mask entries not found in model: {missing[:3]}"
    deleted = 0
    total = 0
    for name, keep in masks.items():
        weight = params[name]
        assert keep.shape == weight.shape, f"{name}: mask {tuple(keep.shape)} vs weight {tuple(weight.shape)}"
        weight.mul_(keep.to(device=weight.device, dtype=weight.dtype))
        deleted += int((~keep).sum().item())
        total += keep.numel()
    return deleted, total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mask-dir", type=pathlib.Path, default=HERE)
    ap.add_argument("--out-dir", type=pathlib.Path, default=HERE)
    ap.add_argument("--work-dir", type=pathlib.Path, default=pathlib.Path("/tmp/bellbot-del2-rebuild"))
    ap.add_argument("--imatrix", type=pathlib.Path, default=None)
    ap.add_argument("--chat-template", type=pathlib.Path, default=DEFAULT_CHAT_TEMPLATE)
    ap.add_argument("--llama-src", type=pathlib.Path, default=None, help="Path to llama.cpp b12977 checkout")
    ap.add_argument("--llama-bin", type=pathlib.Path, default=DEFAULT_LLAMA_BIN)
    ap.add_argument("--manifest", type=pathlib.Path, default=DEFAULT_MANIFEST)
    ap.add_argument("--only-iq4", action="store_true", help="Only quantize & verify IQ4_XS")
    ap.add_argument("--threads", type=int, default=os.cpu_count() or 8)
    args = ap.parse_args()

    args.work_dir.mkdir(parents=True, exist_ok=True)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    imatrix_path = args.imatrix
    if imatrix_path is None:
        cand = args.mask_dir / "apertus-v1.5-8b-bellbot-del2-imatrix.gguf"
        imatrix_path = cand if cand.exists() else (DEL2_IMATRIX if DEL2_IMATRIX.exists() else HOTEL_IMATRIX)
    assert imatrix_path.exists(), f"Imatrix file not found: {imatrix_path}"

    masks = load_mask(args.mask_dir)
    cache_dir = pathlib.Path(snapshot_download(BASE_MODEL, revision=BASE_REVISION))
    tokenizer = AutoTokenizer.from_pretrained(cache_dir)
    model = AutoModelForCausalLM.from_pretrained(
        cache_dir, dtype=torch.bfloat16, device_map="cpu", ignore_mismatched_sizes=True
    )
    restore_xielu_alphas(model, cache_dir)
    deleted, total_tgt = apply_mask(model, masks)
    print(f"Applied {len(masks)} masks: zeroed {deleted:,}/{total_tgt:,} ({100*deleted/8.09e9:.4f}% of 8B)", flush=True)

    merged_dir = args.work_dir / "merged"
    model.config.use_cache = True
    model.save_pretrained(merged_dir, safe_serialization=True, max_shard_size="5GB")
    tokenizer.save_pretrained(merged_dir)
    if args.chat_template.exists():
        ct = args.chat_template.read_text(encoding="utf-8")
        tc_path = merged_dir / "tokenizer_config.json"
        tc = json.loads(tc_path.read_text(encoding="utf-8"))
        tc["chat_template"] = ct
        tc_path.write_text(json.dumps(tc, indent=2, ensure_ascii=False), encoding="utf-8")
        shutil.copy2(args.chat_template, merged_dir / "chat_template.jinja")
    del model

    llama_src = args.llama_src or (args.work_dir / f"llama-{LLAMA_TAG}-src")
    if not llama_src.exists():
        run(["git", "clone", "--depth", "1", "--branch", LLAMA_TAG, "https://github.com/ggml-org/llama.cpp.git", str(llama_src)])

    bf16_gguf = args.work_dir / "apertus-v1.5-8b-bellbot-del2-bf16.gguf"
    run([
        sys.executable, str(llama_src / "convert_hf_to_gguf.py"), str(merged_dir),
        "--outfile", str(bf16_gguf), "--outtype", "bf16", "--model-name", "Apertus v1.5 8b Text",
    ])
    shutil.rmtree(merged_dir, ignore_errors=True)

    so_dirs = [str(args.llama_bin)] + sorted({str(p.parent) for p in args.llama_bin.parent.rglob("*.so*")})
    env = os.environ.copy()
    env["LD_LIBRARY_PATH"] = ":".join(so_dirs + [env.get("LD_LIBRARY_PATH", "")])

    outputs = {"apertus-v1.5-8b-bellbot-del2-iq4_xs.gguf": "IQ4_XS"}
    if not args.only_iq4:
        outputs["apertus-v1.5-8b-bellbot-del2-iq3_m.gguf"] = "IQ3_M"

    manifest = json.loads(args.manifest.read_text(encoding="utf-8")) if args.manifest.exists() else {"files": {}}
    all_matched = True
    for fname, qtype in outputs.items():
        out_p = args.out_dir / fname
        run([
            str(args.llama_bin / "llama-quantize"),
            "--imatrix", str(imatrix_path), str(bf16_gguf), str(out_p), qtype, str(args.threads),
        ], env=env)
        got = sha256_file(out_p)
        exp = manifest.get("files", {}).get(fname, {}).get("sha256", "")
        matched = (got == exp) if exp else False
        all_matched = all_matched and matched
        status = "MATCH" if matched else ("MISMATCH" if exp else "NO_EXPECTED_SHA")
        print(f"{fname}: {out_p.stat().st_size} B | sha256={got} | {status}" + (f" (expected {exp})" if exp and not matched else ""), flush=True)

    if not all_matched:
        sys.exit(2)


if __name__ == "__main__":
    main()
