/**
 * Small sounds, made on the fly (no files): a soft two-note chime when a session finishes, a single
 * low note when it needs you. Quiet, short, and only when you're looking elsewhere.
 */
let context: AudioContext | undefined;

function tone(ctx: AudioContext, frequency: number, start: number, length: number, volume: number) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.value = frequency;
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(start);
  osc.stop(start + length + 0.05);
}

export function playSound(kind: "done" | "needs-you"): void {
  try {
    context ??= new AudioContext();
    const ctx = context;
    if (ctx.state === "suspended") void ctx.resume();
    const now = ctx.currentTime + 0.01;
    if (kind === "done") {
      tone(ctx, 784, now, 0.32, 0.07); // G5
      tone(ctx, 1175, now + 0.09, 0.42, 0.055); // D6
    } else {
      tone(ctx, 523, now, 0.26, 0.08); // C5
      tone(ctx, 523, now + 0.16, 0.3, 0.06);
    }
  } catch {
    // No audio: stay quiet.
  }
}
