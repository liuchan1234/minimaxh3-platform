/**
 * One lock for the image GPU. The drama asset runner and the library look
 * studio each have their own queue, but both submit to the same ComfyUI pod;
 * running two generations at once only makes both slower (and can race pod
 * creation). Callers wrap the whole `imageGen.generate(...)` call in `run`.
 */
export class ImageGate {
  constructor() {
    this.tail = Promise.resolve();
  }

  run(task) {
    const next = this.tail.then(task, task);
    // Keep the chain alive after a rejected generation.
    this.tail = next.then(() => {}, () => {});
    return next;
  }
}
