// Braille frames for the activity spinner — a claude-code-style cycling
// indicator shown while the agent works. The caller owns the timing and
// placement; this module only owns the frame cycle.

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class Spinner {
  private i = 0;

  frame(): string {
    return SPINNER_FRAMES[this.i];
  }

  next(): string {
    this.i = (this.i + 1) % SPINNER_FRAMES.length;
    return this.frame();
  }

  reset(): void {
    this.i = 0;
  }
}