function usableSize(width, height) {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 &&
    width * height <= 16_777_216;
}

// A screenshot exports only pixels already visible to the operator. It
// does not refresh the device or issue an observation for a later gesture.
function displayed(ui) {
  const id = ui.selected, state = ui.state();
  if (!id || !ui.devices?.some(device => device.id === id && device.available) ||
      ['offline', 'connecting'].includes(ui.model?.connectionStatus) ||
      state.blockedReason || typeof ui.api?.saveScreenshot !== 'function') return;
  const live = ui.$('live-screen');
  if (live && !live.hidden) {
    const stream = ui.live?.displayedStream;
    if (stream && ui.live.streaming && usableSize(live.width, live.height) && typeof live.toBlob === 'function')
      return { id, state, source: live, stream };
    return;
  }
  const frame = state.frame, shot = ui.$('shot');
  if (ui.live?.streaming || !frame || frame.blockedReason || ui.displayedFrame !== frame ||
      ui.$('screen')?.hidden !== false || !shot?.complete || !usableSize(shot.naturalWidth, shot.naturalHeight) ||
      !frame.image || shot.currentSrc !== frame.image) return;
  return { id, state, source: shot, frame };
}

export function canSaveDisplayedScreen(ui) {
  return !!displayed(ui);
}

export async function saveDisplayedScreen(ui) {
  const captured = displayed(ui);
  if (!captured) throw Error('SCREENSHOT_UNAVAILABLE');
  let canvas = captured.source;
  if (captured.frame) {
    // Draw the image at its native size, excluding the selection overlay.
    canvas = captured.source.ownerDocument.createElement('canvas');
    canvas.width = captured.source.naturalWidth;
    canvas.height = captured.source.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw Error('SCREENSHOT_UNAVAILABLE');
    context.drawImage(captured.source, 0, 0);
  }
  // toBlob freezes the current pixels synchronously, before any await.
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob || blob.type !== 'image/png' || !blob.size || blob.size > 32 * 1024 * 1024)
    throw Error('INVALID_PNG');
  const bytes = await blob.arrayBuffer();
  const now = displayed(ui);
  if (!now || now.id !== captured.id || now.state !== captured.state || now.stream !== captured.stream ||
      now.frame !== captured.frame || now.source !== captured.source) throw Error('SCREENSHOT_UNAVAILABLE');
  return ui.api.saveScreenshot(bytes);
}
