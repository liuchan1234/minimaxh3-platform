set -u
V=/runpod-volume
D=$V/ui-comfy-image
LOG=$D/output/boot.log
mkdir -p "$D/output" "$D/input" "$D/temp" 2>/dev/null || true
exec >>"$LOG" 2>&1
echo "===== IMAGE POD BOOT $(date -u) ====="
# Serve this log on a second port: port 8188 only opens when ComfyUI is up, so
# without this a slow boot is completely opaque from outside.
python -m http.server 8189 --directory "$D/output" >/dev/null 2>&1 &
. "$V/ui-venv/bin/activate" || echo "VENV ACTIVATE FAIL"
python -V 2>&1

# Qwen-Image needs a working CUDA torch, nothing more. Unlike the H3 pod this
# box never runs Sol-Attn, so a cu12x build is fine — never reinstall torch just
# because the CUDA major version is 12, that is minutes of boot time for nothing.
#
# This venv is SHARED with the H3 video pod and every other project on the
# volume. Installing a torch build here would silently change it for all of
# them — a cu128 install drops Sol-Attn's sparse kernels and makes H3 fall back
# to dense attention (6x slower, OOM at 1.5 MP). If CUDA torch is missing, stop
# with a loud message instead; fixing it is a deliberate, separate decision.
python - <<'PY'
import sys, torch
print("TORCH BEFORE", torch.__version__, "cuda", torch.version.cuda, "avail", torch.cuda.is_available())
sys.exit(0 if torch.cuda.is_available() else 1)
PY
if [ $? -ne 0 ]; then
  echo "FATAL 共享 venv 里没有可用的 CUDA torch —— 不会自动安装，因为 ui-venv 是与 H3 视频 pod 共用的"
  echo "FATAL 生图无法开始；请人工确认后再决定是否升级 torch（注意 H3 需要 cu130 才有 Sol-Attn 稀疏核）"
fi

python - <<'PY'
import torch
print("TORCH", torch.__version__, "cuda", torch.version.cuda, "avail", torch.cuda.is_available())
if torch.cuda.is_available():
    print("DEVICE", torch.cuda.get_device_name(0), "cap", torch.cuda.get_device_capability(0),
          "vram", round(torch.cuda.get_device_properties(0).total_memory / 2**30, 1), "GiB")
PY

# The files both Qwen-Image workflows load. They live on the shared volume so
# this pod never downloads them itself; a missing file is logged loudly here
# instead of surfacing later as a ComfyUI "value not in list" error.
MISSING=""
for f in \
  "$V/models/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors" \
  "$V/models/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors" \
  "$V/models/vae/qwen_image_vae.safetensors" \
  "$V/models/loras/Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors" \
  "$V/models/diffusion_models/qwen_image_edit_2509_fp8_e4m3fn.safetensors" \
  "$V/models/loras/Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors"; do
  if [ -s "$f" ]; then
    echo "MODEL OK $(du -h "$f" | cut -f1) $f"
  else
    echo "MODEL MISSING $f"
    MISSING=1
  fi
done
if [ -n "$MISSING" ]; then
  echo "WARNING 生图模型不完整：先在本地跑 node scripts/download-qwen-models.mjs 下载到共享卷"
fi

cd "$V/ui-comfy" || echo "APP DIR MISSING"
echo "===== starting image ComfyUI $(date -u) ====="
exec python main.py --disable-auto-launch --listen 0.0.0.0 --port 8188 --extra-model-paths-config "$V/ui-comfy/extra_model_paths.yaml" --input-directory "$D/input" --output-directory "$D/output" --temp-directory "$D/temp"
