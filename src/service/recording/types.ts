export type RecordingPacket = {
  track: 'video' | 'audio';
  data: Buffer;
  ptsUs: number;
  config: boolean;
  keyFrame: boolean;
  width?: number;
  height?: number;
};

export type RecordingOptions = {
  startPolicy?: 'before_task' | 'on_target' | 'after_success' | 'immediate';
  durationSeconds?: number;
  audio?: boolean;
  allowSilent?: boolean;
  detectLoop?: boolean;
  mode?: 'timed' | 'video' | 'live';
  count?: number;
  sameAuthor?: boolean;
  fromStart?: boolean;
  autoCrop?: boolean;
  segmentSeconds?: number;
  reconnectAttempts?: number;
};

export type RecordingPart = {
  index: number;
  crop?: { width: number; height: number; startMs: number; endMs: number };
  durationMs: number;
  sizeBytes: number;
  downloadUrl: string;
};

export type ScreenRecording = RecordingOptions & {
  durationSeconds: number;
  audioFallback?: 'RECORDING_AUDIO_UNAVAILABLE';
  id: string;
  deviceId: string;
  status: 'starting' | 'recording' | 'reconnecting' | 'processing' | 'stopping' | 'completed' | 'failed';
  parts?: RecordingPart[];
  reconnects?: number;
  completedVideos?: number;
  stopReason?: 'manual' | 'duration' | 'videoEnded' | 'liveEnded';
  audio: boolean;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  expiresAt?: string;
  durationMs?: number;
  sizeBytes?: number;
  reason?: string;
  cleanupError?: string;
  downloadUrl?: string;
};
