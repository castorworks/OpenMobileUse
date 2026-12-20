import { t } from '../i18n/index.mjs';
import { label } from './access.mjs';

const statusKeys = {
  active: 'antiIdleActive', asleep: 'antiIdleAsleep', starting: 'antiIdleStarting',
  offline: 'antiIdleOffline', error: 'antiIdleError', unsupported: 'antiIdleUnsupported',
};

export function bindAntiIdle(ui) {
  const { $, api } = ui;
  const toggle = $('awake-global'), mode = $('awake-mode'), status = $('awake-status');
  let settings, timer, failed, saving, generation = 0;

  function render() {
    $('anti-idle').hidden = !settings && !failed;
    const device = ui.devices.find(item => item.id === ui.selected);
    const row = settings?.devices.find(item => item.id === device?.id);
    toggle.checked = !!settings?.enabled;
    toggle.disabled = saving || !settings?.canEditGlobal;
    $('awake-device').hidden = !row || row.status === 'unsupported';
    if (row) {
      $('awake-name').textContent = label(ui, device);
      $('awake-inherit').textContent = t(settings.enabled ? 'antiIdleInheritOn' : 'antiIdleInheritOff');
      mode.disabled = saving || !settings.canEdit;
      mode.value = row.mode;
    }
    const key = failed ? 'antiIdleRequestFailed' : row ? statusKeys[row.status] : 'antiIdleScope';
    status.dataset.state = failed ? 'error' : row?.status || '';
    status.textContent = key ? t(key) : '';
  }

  async function sync(change) {
    clearTimeout(timer);
    const request = ++generation;
    saving = !!change;
    if (saving) render();
    try {
      const result = await api.antiIdle(change);
      if (request !== generation) return;
      settings = result;
      failed = false;
    } catch {
      if (request !== generation) return;
      failed = true;
    }
    saving = false;
    render();
    if (settings?.enabled || settings?.devices.some(row => row.mode === 'on')) {
      const starting = settings.devices.some(row => row.status === 'starting');
      timer = setTimeout(() => sync(), starting ? 1500 : 6000);
    }
  }

  toggle.onchange = () => sync({ mode: toggle.checked ? 'on' : 'off' });
  mode.onchange = () => {
    if (ui.selected) return sync({ deviceId: ui.selected, mode: mode.value });
  };

  function connect(supported) {
    if (supported) {
      if (!saving) void sync();
      return;
    }
    generation++;
    clearTimeout(timer);
    settings = undefined;
    failed = saving = false;
    render();
  }
  return { connect, render };
}
