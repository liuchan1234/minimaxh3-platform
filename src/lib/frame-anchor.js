// First/last-frame helpers for shot-to-shot continuity.
//
// The H3 node does not expose a first_frame input, so continuity is done with
// plain images: the last frame of the previous clip is handed to the next shot
// as an extra reference picture, and the prompt states that this shot's opening
// frame must match it. That is a strong hint, not the hard constraint a real
// fl2va input would give — which is why every anchored shot is measured back
// with SSIM so the user can see whether the model actually obeyed.

/** Last frame of a clip. -sseof seeks near EOF, then one frame is decoded. */
export const lastFrameArgs = (clip, out) => [
  '-y', '-sseof', '-0.15', '-i', clip,
  '-frames:v', '1', '-update', '1', out
];

/** First frame of a clip, for measuring what the model actually produced. */
export const firstFrameArgs = (clip, out) => [
  '-y', '-i', clip,
  '-frames:v', '1', '-update', '1', out
];

/**
 * SSIM between two stills. Both sides are scaled to the same width first, so a
 * 1344x768 anchor and a 720x1280 output can still be compared.
 */
export const ssimArgs = (a, b) => [
  '-y', '-i', a, '-i', b,
  '-lavfi', '[0:v]scale=512:-2,format=gray[a];[1:v]scale=512:-2,format=gray[b];[a][b]ssim',
  '-f', 'null', '-'
];

/** `SSIM ... All:0.912345 (10.57)` -> 0.912345; null when ffmpeg said nothing. */
export function parseSsim(stderr) {
  const match = /All:([0-9]*\.?[0-9]+)/.exec(String(stderr ?? ''));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
}

/**
 * Whether this shot is the same take as the one before it. The storyboard's
 * `transition` says so directly; older storyboards have no such field, so we
 * keep the old heuristic (framing and angle unchanged) as a fallback.
 */
export function isContinuation(previous, shot) {
  const transition = String(shot?.transition ?? '').trim().toLowerCase();
  if (transition === 'continuous') return true;
  if (transition === 'cut') return false;

  const framing = String(shot?.framing ?? '').trim();
  if (!framing) return false; // unknown framing: assume a cut, not a continuation
  const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
  return same(shot.framing, previous?.framing) && same(shot.angle, previous?.angle);
}
