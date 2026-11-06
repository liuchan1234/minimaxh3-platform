#!/bin/bash
# Boot script for the Qwen-Image model download pod.
# Downloads the files the Qwen-Image-2512 (text-to-image) and Qwen-Image-Edit
# 2509 (reference-image) workflows load into the shared network volume, then
# serves this directory over HTTP so the download can be followed from outside
# (RunPod has no exec API).
#
# Partial files are kept under $S/dl-cache, so a reaped pod can simply be
# recreated and the download resumes.
set -u
V=/runpod-volume
M=$V/models
S=$V/ui-comfy-image
mkdir -p "$M/diffusion_models" "$M/text_encoders" "$M/vae" "$M/loras" "$S/dl-cache" 2>/dev/null || true

LOG=$S/dl.log
exec >>"$LOG" 2>&1
echo "===== QWEN IMAGE MODEL DOWNLOAD $(date -u) ====="
python -V
df -h "$V" 2>/dev/null || true
du -sh "$M"/* 2>/dev/null || true

python -m pip install --no-cache-dir -q "huggingface_hub>=0.30" || echo "PIP FAIL"

# Xet transfers do not resume as reliably as the plain resolve endpoint, and a
# pod in this account can disappear at any moment, so force the resumeable path.
export HF_HUB_DISABLE_XET=1
export HF_HUB_ENABLE_HF_TRANSFER=0
rm -f "$S/dl.done" "$S/dl.failed"

python - <<'PY'
import json
import os
import threading
import time
from huggingface_hub import HfApi, hf_hub_download

V = "/runpod-volume"
M = f"{V}/models"
CACHE = f"{V}/ui-comfy-image/dl-cache"
STATUS = f"{V}/ui-comfy-image/dl.status"
DONE = f"{V}/ui-comfy-image/dl.done"

JOBS = [
    (
        "diffusion",
        "Comfy-Org/Qwen-Image_ComfyUI",
        "split_files/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors",
        f"{M}/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors",
    ),
    (
        "text_encoder",
        "Comfy-Org/Qwen-Image_ComfyUI",
        "split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
        f"{M}/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
    ),
    (
        "vae",
        "Comfy-Org/Qwen-Image_ComfyUI",
        "split_files/vae/qwen_image_vae.safetensors",
        f"{M}/vae/qwen_image_vae.safetensors",
    ),
    (
        "lora",
        "lightx2v/Qwen-Image-2512-Lightning",
        "Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors",
        f"{M}/loras/Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors",
    ),
    (
        "edit_diffusion",
        "Comfy-Org/Qwen-Image-Edit_ComfyUI",
        "split_files/diffusion_models/qwen_image_edit_2509_fp8_e4m3fn.safetensors",
        f"{M}/diffusion_models/qwen_image_edit_2509_fp8_e4m3fn.safetensors",
    ),
    (
        "edit_lora",
        "lightx2v/Qwen-Image-Lightning",
        "Qwen-Image-Edit-2509/Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors",
        f"{M}/loras/Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors",
    ),
]

state = {"phase": "starting", "file": "", "done_bytes": 0, "total_bytes": 0, "files": {}}
lock = threading.Lock()


def write_status():
    with lock:
        try:
            with open(STATUS + ".tmp", "w") as fh:
                json.dump(state, fh, ensure_ascii=False)
            os.replace(STATUS + ".tmp", STATUS)
        except OSError as exc:
            print("STATUS WRITE FAIL", exc, flush=True)


def incomplete_bytes():
    total = 0
    for root, _dirs, names in os.walk(CACHE):
        for name in names:
            if name.endswith(".incomplete"):
                try:
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
    return total


stop = threading.Event()


def monitor():
    while not stop.is_set():
        with lock:
            state["done_bytes"] = sum(state["files"].values()) + incomplete_bytes()
        write_status()
        print(
            "[progress] %.2f / %.2f GB — %s"
            % (state["done_bytes"] / 1e9, state["total_bytes"] / 1e9, state["file"]),
            flush=True,
        )
        time.sleep(20)


try:
    api = HfApi()
    sizes = {}
    for key, repo, _filename, _dest in JOBS:
        try:
            info = api.model_info(repo, files_metadata=True)
            for sibling in info.siblings or []:
                if sibling.rfilename == _filename:
                    sizes[key] = sibling.size or 0
        except Exception as exc:  # size lookup is best-effort
            print("SIZE LOOKUP FAIL", repo, exc, flush=True)
    with lock:
        state["total_bytes"] = sum(sizes.values())
    write_status()
    threading.Thread(target=monitor, daemon=True).start()

    for key, repo, filename, dest in JOBS:
        expected = sizes.get(key, 0)
        if os.path.exists(dest) and expected and os.path.getsize(dest) == expected:
            print("SKIP (already complete)", dest, flush=True)
            with lock:
                state["files"][key] = expected
            continue

        os.makedirs(os.path.dirname(dest), exist_ok=True)
        slug = filename.replace("/", "__")
        with lock:
            state["phase"] = "downloading"
            state["file"] = filename
        write_status()
        print(f"GET {repo} :: {filename} -> {dest}", flush=True)
        started = time.time()
        path = hf_hub_download(
            repo_id=repo,
            filename=filename,
            local_dir=os.path.join(CACHE, slug),
        )
        size = os.path.getsize(path)
        if expected and size != expected:
            raise RuntimeError(f"size mismatch for {filename}: {size} != {expected}")
        os.replace(path, dest)
        with lock:
            state["files"][key] = size
            state["done_bytes"] = sum(state["files"].values())
        print(
            "OK %s %.2f GB in %.0fs" % (dest, size / 1e9, time.time() - started), flush=True
        )
        write_status()

    with lock:
        state["phase"] = "done"
        state["file"] = ""
    write_status()
    with open(DONE, "w") as fh:
        json.dump(state["files"], fh, ensure_ascii=False, indent=2)
    print("ALL DONE", json.dumps(state["files"]), flush=True)
    stop.set()
except Exception as exc:
    stop.set()
    with lock:
        state["phase"] = "failed"
        state["error"] = repr(exc)
    write_status()
    print("DOWNLOAD FAILED", repr(exc), flush=True)
    with open("/runpod-volume/ui-comfy-image/dl.failed", "w") as fh:
        fh.write(repr(exc))
PY

echo "===== download phase exit: $? at $(date -u) ====="
exec python -m http.server 8188 --directory "$S"
