export type PreviewTouch = {
  phase: 'down' | 'move' | 'up' | 'cancel';
  x: number;
  y: number;
  width: number;
  height: number;
};

// MOVE is fire-and-forget. A driver that queues a release behind earlier
// samples returns a promise until the release has reached the transport.
export type TouchSender = (event: PreviewTouch) => void | Promise<void>;
export type BindPreviewTouch = (send: TouchSender | undefined) => void;

// Live gestures refer to the displayed frame by number. Its bytes never
// become a verified observation or a recording step.
export type PreviewFrame = {
  format: 'jpeg' | 'png' | 'h264';
  data: Buffer;
  keyFrame?: boolean;
};
