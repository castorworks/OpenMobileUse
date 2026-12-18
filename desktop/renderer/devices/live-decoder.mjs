// The stream uses Annex B. Derive the actual AVC profile and level from the
// sequence parameter set that accompanies a key frame.
function avcCodec(data) {
  for (let i = 3; i + 3 < data.length; i++) {
    if (data[i - 3] === 0 && data[i - 2] === 0 && data[i - 1] === 1 && (data[i] & 31) === 7) {
      const profile = Array.from(data.subarray(i + 1, i + 4), byte => byte.toString(16).padStart(2, '0'));
      return 'avc1.' + profile.join('');
    }
  }
  throw Error('MISSING_AVC_CONFIG');
}

export function createLiveDecoder(canvas, displayed, onVideoError) {
  let video, closed = false, received = 0;
  let resume;
  const context = canvas.getContext('2d', { alpha: false });

  function draw(frame, format, sequence) {
    try {
      if (closed) return;
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > received) throw Error('INVALID_PREVIEW_FRAME');
      const width = frame.displayWidth ?? frame.width;
      const height = frame.displayHeight ?? frame.height;
      const resized = canvas.width !== width || canvas.height !== height;
      if (resized) {
        canvas.width = width;
        canvas.height = height;
      }
      context.drawImage(frame, 0, 0, width, height);
      displayed(format, resized, sequence);
    } finally {
      frame.close();
    }
  }

  function closeVideo() {
    resume?.();
    if (video && video.state !== 'closed') video.close();
    video = undefined;
  }

  async function decode({ format, data, keyFrame }) {
    if (closed) return;
    const sequence = ++received;
    if (format === 'jpeg' || format === 'png') {
      closeVideo();
      const bitmap = await createImageBitmap(new Blob([data], { type: 'image/' + format }));
      draw(bitmap, format, sequence);
      return;
    }
    if (format !== 'h264') throw Error('INVALID_PREVIEW_FORMAT');
    if (!video) {
      if (!keyFrame) return;
      const decoder = new VideoDecoder({
        output(frame) {
          if (decoder !== video) return frame.close();
          try {
            draw(frame, format, frame.timestamp);
          } catch {
            onVideoError();
          }
        },
        error() { if (decoder === video) onVideoError(); },
      });
      video = decoder;
      video.configure({ codec: avcCodec(data), optimizeForLatency: true });
    }
    // A short burst after a window transition must not tear down the input
    // socket. Backpressure the frame reader until WebCodecs makes room.
    if (video.decodeQueueSize >= 4) {
      const decoder = video;
      await new Promise(resolve => {
        const settled = () => {
          decoder.removeEventListener('dequeue', settled);
          clearTimeout(timeout);
          resume = undefined;
          resolve();
        };
        const timeout = setTimeout(settled, 500);
        resume = settled;
        decoder.addEventListener('dequeue', settled);
      });
      if (closed || video !== decoder) return;
      if (video.decodeQueueSize >= 4) return onVideoError();
    }
    // WebCodecs preserves the chunk timestamp through asynchronous decoding.
    // Identify the picture actually drawn even when newer chunks are queued.
    video.decode(new EncodedVideoChunk({ type: keyFrame ? 'key' : 'delta', timestamp: sequence, data }));
  }

  return {
    decode,
    close() {
      closed = true;
      closeVideo();
      canvas.width = canvas.height = 0;
    },
  };
}
