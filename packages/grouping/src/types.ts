/**
 * Stack frame. Structurally identical to `Frame` in `@faro/protocol`; redeclared here so that
 * this package keeps zero dependencies (a type test in the protocol package guards the match).
 */
export interface Frame {
  file?: string | undefined;
  function?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  inApp?: boolean | undefined;
  module?: string | undefined;
}

export interface ParsedStack {
  /** Error type from the header line (`TypeError: …`), V8 only. */
  type?: string;
  /** Message from the header line(s), V8 only. */
  message?: string;
  /** Frames, top of the stack first. */
  frames: Frame[];
}
