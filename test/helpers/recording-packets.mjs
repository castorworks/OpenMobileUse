// A 16x16 red IDR and a stereo silent frame, encoded with libx264 baseline
// and FFmpeg AAC-LC, respectively. No SEI, ADTS or external media files.
export function recordingPackets(audio = true) {
  const video = { track: 'video', width: 16, height: 16 };
  const packets = [
    { ...video, config: true, keyFrame: false, ptsUs: 0,
      data: Buffer.from('000000016742c00ad91ec044000003000400000300f03c4899200000000168cb83cb20', 'hex') },
    { ...video, config: false, keyFrame: true, ptsUs: 12_345_000,
      data: Buffer.from('0000016588840af118a00024031c00043ae3800097c6', 'hex') },
  ];
  if (audio) {
    packets.splice(1, 0, { track: 'audio', config: true, keyFrame: false, ptsUs: 0, data: Buffer.from('1190', 'hex') });
    packets.push({ track: 'audio', config: false, keyFrame: false, ptsUs: 12_345_000,
      data: Buffer.from('211004608c1c', 'hex') });
  }
  return packets;
}
