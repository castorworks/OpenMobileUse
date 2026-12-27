import { t, nice, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { renderShortcuts } from '../components/buttons.mjs';
import { runActive, displayRun } from '../state.mjs';
import { label, deviceBadge } from './access.mjs';
import { bindAntiIdle } from './anti-idle.mjs';

export function createDevices(ui, { refresh, markFrame, refreshLibrary, render, status, showPlatformTools }) {
  const { $, api, state } = ui;
  const { message, feedback, setStatus } = status;
  let scanPending, androidScanTimer, refreshAfterReconnect;
  let pollInterval = 1000, supportsAntiIdle;
  const antiIdle = bindAntiIdle(ui);

  function renderDevices() {
    antiIdle.render();
    $('devices').replaceChildren(
      ...ui.devices.map((device) => {
        const b = element('button', undefined, 'device' + (device.available ? ' online' : ''));
        const [status, detail] = deviceBadge(device, state(device.id));
        b.dataset.state = status;
        b.dataset.device = device.id;
        b.setAttribute('aria-current', String(device.id === ui.selected));
        b.title = device.id;
        const connection = device.platform === 'android' && device.connection === 'unknown' ? '' : device.connection;
        const wrap = element('span');
        wrap.append(
          element('strong', label(ui, device)),
          element(
            'small',
            (device.connection === 'emulator'
              ? t('emulator')
              : [
                  device.platform === 'harmony' ? t('harmony') : nice(device.platform),
                  connection === 'network' ? t('network') : (connection || '').toUpperCase(),
                ]
                  .filter(Boolean)
                  .join(' · ')) +
              ' · ' +
              detail,
          ),
        );
        b.append(element('span', undefined, 'device-symbol'), wrap, element('i'));
        b.onclick = () => selectDevice(device);
        return b;
      }),
    );
  }

  function updateAndroidSetupButton() {
    const button = $('prepare-android');
    button.hidden = !ui.androidSetup?.supported || (!ui.androidSetup.missing.length && !ui.androidPreparing);
    button.disabled = ui.androidPreparing;
    button.textContent = ui.androidPreparing ? t('preparingAndroid') : t('prepareAndroid');
  }

  function scan() {
    scanPending ??= scanDevices().finally(() => {
      scanPending = undefined;
      $('scan').disabled = ui.androidPreparing;
    });
    return scanPending;
  }

  function replaceDevices(devices) {
    const previous = ui.devices.find(item => item.id === ui.selected);
    const old = new Map(ui.devices.map(item => [item.id, item]));
    ui.devices = devices;
    for (const item of devices) {
      // Never reuse an old gesture or review token across a disconnect.
      const prior = old.get(item.id);
      if (prior?.available === item.available) continue;
      const s = state(item.id);
      s.connectionVersion++;
      if (!item.available) s.diagnostic = null;
      if (s.frame) markFrame(item.id, null);
      if (item.id === ui.selected && prior) refreshAfterReconnect = item.available ? item.id : undefined;
    }
    if (ui.selected && !ui.devices.some((t) => t.id === ui.selected) && !state().active) ui.selected = '';
    const androidDevices = ui.devices.filter((t) => t.platform === 'android');
    if (!ui.androidPreparing) {
      const unauthorized = androidDevices.filter(device => device.state === 'unauthorized');
      const offline = androidDevices.filter(device => device.state === 'offline');
      if (ui.androidSetup?.supported && ui.androidSetup.missing.length) {
        setStatus('scan-status', () => t('androidComponentsMissing'));
      } else if (
        ui.scanErrors.android && (previous ? previous.platform === 'android' : !ui.devices.length)
      ) {
        setStatus('scan-status', () => t('androidScanUnavailable'));
      } else if (
        previous?.platform === 'android' &&
        previous.connection !== 'emulator' &&
        !androidDevices.some((t) => t.id === previous.id)
      ) {
        setStatus('scan-status', () => t(previous.connection === 'usb' ? 'usbDeviceLost' : 'networkDeviceLost'));
      } else if (unauthorized.length) {
        setStatus('scan-status', () => t('androidAuthorize', { devices: unauthorized.map(device => label(ui, device)) }));
      } else if (offline.length) {
        setStatus('scan-status', () => t('androidOffline', { devices: offline.map(device => label(ui, device)) }));
      } else {
        setStatus('scan-status', ui.devices.length ? '' : () => t('noDevices'));
      }
    }
  }

  function refreshReconnectedDevice() {
    if (!refreshAfterReconnect) return;
    const id = refreshAfterReconnect, device = ui.devices.find(item => item.id === id);
    const s = state(id);
    // A previous capture or a running task may still be finishing. A fresh
    // frame from that task already provides the new connection's diagnostics.
    if (id !== ui.selected || !device?.available || s.frame) {
      refreshAfterReconnect = undefined;
      return;
    }
    if (device.busy || s.busy || s.active || ui.model?.connectionStatus !== 'online') return;
    refreshAfterReconnect = undefined;
    void refresh(id);
  }

  function applyMonitor(devices, diagnostics) {
    const previous = ui.devices;
    // A capture or operation completed during the request takes priority
    // over its older status sample, including pending-action decisions.
    for (const device of devices) {
      const s = state(device.id);
      if (device.available && diagnostics.has(device.id) && (s.busy || s.diagnostic !== diagnostics.get(device.id))) {
        const old = previous.find(item => item.id === device.id);
        if (!old.available) continue;
        device.screenState = old.screenState;
        device.needsReview = old.needsReview;
        device.busy = old.busy;
      }
    }
    const changed = devices.length !== previous.length || devices.some((item, i) =>
      ['id', 'model', 'platform', 'connection', 'state', 'available', 'errorCode', 'busy', 'needsReview']
        .some(key => item[key] !== previous[i][key]));
    if (changed) {
      replaceDevices(devices);
      if (devices.length !== previous.length) antiIdle.connect(supportsAntiIdle);
      render();
    } else if (devices.some(({ screenState: screen }, i) =>
      screen?.lock !== previous[i].screenState?.lock || screen?.power !== previous[i].screenState?.power)) {
      ui.devices = devices;
      renderDevices();
      renderShortcuts(ui);
    }
    refreshReconnectedDevice();
  }

  function watch(page) {
    let timer, stopped = false, pending = false;
    const visible = () => !stopped && !page.hidden;
    const online = () => visible() && !scanPending && !ui.androidPreparing && ui.model?.connectionStatus === 'online';
    async function poll() {
      if (!visible() || pending) return;
      pending = true;
      const start = performance.now();
      let delay = pollInterval;
      try {
        if (!online()) return;
        const previous = ui.devices;
        const diagnostics = new Map(previous.map(({ id }) => [id, state(id).diagnostic]));
        const result = await api.devices('monitor').catch(() => {
          // Preserve the last successful reading during a service outage.
          delay = 5000;
        });
        if (result && online() && previous === ui.devices) applyMonitor(result.devices, diagnostics);
      } finally {
        pending = false;
        if (visible()) timer = setTimeout(poll, Math.max(250, delay - (performance.now() - start)));
      }
    }
    function visibility() {
      clearTimeout(timer);
      if (visible()) void poll();
    }
    page.addEventListener('visibilitychange', visibility);
    page.defaultView.addEventListener('pagehide', () => {
      stopped = true;
      clearTimeout(timer);
      page.removeEventListener('visibilitychange', visibility);
    }, { once: true });
    timer = setTimeout(poll, 1000);
  }

  async function scanDevices() {
    $('scan').disabled = true;
    try {
      const r = await api.devices();
      pollInterval = r.supportsMonitor ? 1000 : 5000;
      supportsAntiIdle = r.supportsAntiIdle;
      ui.scanErrors = r.scanErrors ?? {};
      ui.androidSetup = r.androidSetup;
      if (ui.model) ui.model.modelProfiles = r.modelProfiles || [];
      replaceDevices(r.devices);
      antiIdle.connect(r.supportsAntiIdle);
      updateAndroidSetupButton();
      render();
      refreshReconnectedDevice();
      const online = ui.devices.filter((t) => t.available);
      if (!ui.selected && online.length === 1 &&
          (online[0].platform !== 'android' || !ui.androidSetup?.missing.length))
        await selectDevice(online[0]);
    } catch (error) {
      if (!ui.androidPreparing) setStatus('scan-status', () => describe(error.message));
    }
  }

  async function rescanAndroid() {
    clearTimeout(androidScanTimer);
    const deadline = Date.now() + 60000;
    const check = async () => {
      if (ui.androidPreparing) return;
      const previous = ui.selected;
      await scanPending;
      await scan();
      if (ui.devices.some((t) => t.platform === 'android' && t.available)) {
        if (previous && previous === ui.selected && ui.devices.find((t) => t.id === ui.selected)?.platform === 'android' && !state().frame)
          await refresh();
      } else if (Date.now() < deadline && ui.androidSetup?.missing.length === 0) {
        androidScanTimer = setTimeout(check, 1500);
      }
    };
    await check();
  }

  async function prepareAndroid() {
    if (ui.androidPreparing) return;
    ui.androidPreparing = true;
    clearTimeout(androidScanTimer);
    updateAndroidSetupButton();
    $('scan').disabled = true;
    setStatus('scan-status', () => t('checkingAndroidTools'));
    try {
      await api.platformSetup('android');
    } catch (e) {
      const detail = () => describe(e.message);
      setStatus('scan-status', detail);
      feedback('settings-status', detail, 'error');
      return;
    } finally {
      ui.androidPreparing = false;
      updateAndroidSetupButton();
      $('scan').disabled = !!scanPending;
    }
    await rescanAndroid();
    feedback('settings-status', () => t('androidReady'), 'info');
    if ($('dialog').open && !$('model-content').hidden) await showPlatformTools();
  }

  async function selectDevice(t) {
    refreshAfterReconnect = undefined;
    ui.selected = t.id;
    ui.gesture = null;
    ui.mode = 'select';
    $('text').value = '';
    render();
    const s = state(t.id);
    const historyVersion = ++s.historyVersion, runVersion = s.runVersion;
    const chats = refreshLibrary(t.id, s.chat?.id);
    const history = api
      .history(t.id)
      .then((data) => {
        if (historyVersion !== s.historyVersion) return;
        if (runVersion === s.runVersion) {
          s.history = data.history;
          if (runActive(data.current) && !s.completedRuns.has(data.current.id)) s.active = data.current;
        } else {
          // Keep terminal records received while loading history.
          for (const row of data.history)
            if (!s.history.some(x => x.id === row.id)) displayRun(s, row);
        }
        if (s.active?.mode === 'chat' && s.chat?.id !== s.active.chatId)
          refreshLibrary(t.id, s.active.chatId);
        if (!s.current) s.current = s.active?.mode === 'agent' ? s.active : s.history[0];
        if (ui.selected === t.id) render();
      })
      .catch((e) => message(t.id, () => describe(e.message)));
    await history;
    const current = ui.devices.find(device => device.id === t.id);
    if (historyVersion === s.historyVersion && runVersion === s.runVersion &&
        !s.busy && !s.active && current?.available && !current.busy && !s.watchError)
      await refresh(t.id);
    await chats;
  }

  $('emulator').onclick = async () => {
    $('emulator').disabled = true;
    $('emulator').textContent = t('preparingEmulator');
    try {
      await api.startEmulator();
      await scan();
    } catch (e) {
      setStatus('scan-status', () => describe(e.message));
    } finally {
      $('emulator').disabled = false;
      $('emulator').textContent = t('startEmulator');
    }
  };
  $('scan').onclick = scan;
  $('prepare-android').onclick = prepareAndroid;

  async function rescan() {
    await scanPending;
    await scan();
  }

  return { renderDevices, selectDevice, scan, rescan, watch, updateAndroidSetupButton, prepareAndroid, rescanAndroid, antiIdle };
}
