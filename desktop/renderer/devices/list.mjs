import { t, nice, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { runActive, displayRun } from '../state.mjs';
import { label, deviceWarning } from './access.mjs';
import { bindAntiIdle } from './anti-idle.mjs';

export function createDevices(ui, { refresh, refreshLibrary, render, status, showPlatformTools }) {
  const { $, api, state } = ui;
  const { message, feedback, setStatus } = status;
  let scanPending, androidScanTimer;
  const antiIdle = bindAntiIdle(ui);

  function renderDevices() {
    antiIdle.render();
    $('devices').replaceChildren(
      ...ui.devices.map((device) => {
        const b = element('button', undefined, 'device' + (device.available ? ' online' : ''));
        const s = state(device.id);
        const status = s.active
          ? 'running'
          : !device.available
            ? 'offline'
            : s.blockedReason || s.diagnostic?.controllable === false
              ? 'warning'
              : s.frame
                ? 'ready'
                : 'discovered';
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
              {
                running: t('running'),
                offline: t(
                  ['unauthorized', 'offline'].includes(device.state) ? device.state : 'unavailable',
                ),
                warning: deviceWarning(s),
                ready: t('ready'),
                discovered: t('discovered'),
              }[status],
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

  async function scanDevices() {
    $('scan').disabled = true;
    try {
      const r = await api.devices();
      const previous = ui.devices.find((t) => t.id === ui.selected);
      ui.devices = r.devices;
      antiIdle.connect(r.supportsAntiIdle);
      ui.scanErrors = r.scanErrors ?? {};
      ui.androidSetup = r.androidSetup;
      if (ui.model) ui.model.modelProfiles = r.modelProfiles || [];
      if (ui.selected && !ui.devices.some((t) => t.id === ui.selected) && !state().active) ui.selected = '';
      const androidDevices = ui.devices.filter((t) => t.platform === 'android');
      if (!ui.androidPreparing) {
        if (ui.androidSetup?.supported && ui.androidSetup.missing.length) {
          setStatus('scan-status', () => t('androidComponentsMissing'));
        } else if (
          r.unavailable.includes('android') && (previous ? previous.platform === 'android' : !ui.devices.length)
        ) {
          setStatus('scan-status', () => t('androidScanUnavailable'));
        } else if (
          previous?.platform === 'android' &&
          previous.connection !== 'emulator' &&
          !androidDevices.some((t) => t.id === previous.id)
        ) {
          setStatus('scan-status', () => t(previous.connection === 'usb' ? 'usbDeviceLost' : 'networkDeviceLost'));
        } else if (androidDevices.some((t) => t.state === 'unauthorized')) {
          setStatus('scan-status', () => t('androidAuthorize'));
        } else if (androidDevices.some((t) => t.state === 'offline')) {
          setStatus('scan-status', () => t('androidOffline'));
        } else {
          setStatus('scan-status', ui.devices.length ? '' : () => t('noDevices'));
        }
      }
      updateAndroidSetupButton();
      render();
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
    ui.selected = t.id;
    ui.gesture = null;
    ui.mode = 'select';
    $('text').value = '';
    render();
    const s = state(t.id);
    const historyVersion = ++s.historyVersion, runVersion = s.runVersion;
    const chats = refreshLibrary(t.id, s.chat?.id);
    const history = api
      .history(t.id, true)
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
        if (!s.current) s.current = s.active?.mode === 'script' ? s.active : s.history[0];
        if (ui.selected === t.id) render();
      })
      .catch((e) => message(t.id, () => describe(e.message)));
    await history;
    if (historyVersion === s.historyVersion && runVersion === s.runVersion &&
        !s.busy && !s.active && t.available && !t.busy && !s.watchError)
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

  return { renderDevices, selectDevice, scan, rescan, updateAndroidSetupButton, prepareAndroid, rescanAndroid, antiIdle };
}
