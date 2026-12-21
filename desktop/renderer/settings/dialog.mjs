import { t, displayLanguage, localized, issueMessages, describe, nice, clock } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { blockedScreens } from '../devices/access.mjs';
import { createServiceEditor } from './service.mjs';

export function createSettings(ui, { status, busy, markFrame, deviceList, render, composer, changeLanguage }) {
  const { $, api, states } = ui;
  const { feedback, setStatus } = status;
  const { prepareAndroid, rescanAndroid, rescan } = deviceList;
  const service = createServiceEditor(ui);

  function dialog(title, settings = false) {
    $('dialog-title').textContent = title;
    $('diagnostic-content').hidden = settings;
    $('model-content').hidden = !settings;
    if (!$('dialog').open) $('dialog').showModal();
  }

  let platformEnvironment, installingHosSdk = false;
  function showPlatformTools() {
    return api
      .environment()
      .then((env) => {
        platformEnvironment = env;
        renderPlatformTools(env);
      })
      .catch((e) => {
        feedback('settings-status', () => describe(e.message), 'error');
      });
  }
  async function installHosSdk() {
    if (installingHosSdk || !ui.model.local) return;
    installingHosSdk = true;
    renderPlatformTools(platformEnvironment);
    feedback('settings-status', () => t('installingHosSdk'), 'info');
    try {
      await api.platformSetup('hoscrcpy');
      feedback('settings-status', () => t('reconnectHosPreview'), 'success');
    } catch (e) {
      feedback('settings-status', () => describe(e.message), 'error');
    } finally {
      installingHosSdk = false;
      if (ui.model.local) await showPlatformTools();
    }
  }
  function renderPlatformTools(env) {
    $('platforms').replaceChildren(
      ...(ui.model.macHost ? ['ios', 'android', 'harmony'] : ['android', 'harmony']).map((k) => {
        const row = element('p', nice(k) + ' · ' + t(env[k] ? 'toolchainFound' : 'toolchainMissing'));
        if (k === 'harmony' && env.hosSdkInstalled) row.append(' · ' + t('hosSdkInstalled'));
        if (ui.scanErrors[k]) row.append(' · ' + t('lastScanFailed') + ' · ' + describe(ui.scanErrors[k]));
        if (k === 'android' && env.androidSetup.supported) {
          if (!env.android) {
            const setup = element('button', t('preparePlatform'), 'text-button');
            setup.onclick = prepareAndroid;
            row.append(setup);
          }
          const choose = element('button', t('chooseAndroidSdk'), 'text-button');
          choose.onclick = async () => {
            if (ui.androidPreparing) return;
            choose.disabled = true;
            try {
              if (await api.chooseAndroidSdk()) {
                await rescanAndroid();
                await showPlatformTools();
              }
            } catch (e) {
              feedback('settings-status', () => describe(e.message), 'error');
            } finally {
              choose.disabled = false;
            }
          };
          row.append(choose);
        } else if (!env[k]) {
          const link = element('button', t('getPlatformTools'), 'text-button');
          link.onclick = async () => {
            link.disabled = true;
            try {
              await api.platformSetup(k);
            } catch (e) {
              feedback('settings-status', () => describe(e.message), 'error');
            } finally {
              link.disabled = false;
            }
          };
          row.append(link);
        } else if (k === 'harmony' && !env.hosSdkInstalled) {
          const setup = element('button', t('installHosSdk'), 'text-button');
          setup.disabled = installingHosSdk;
          setup.onclick = installHosSdk;
          row.append(' · ' + t('hosSdkDownload'), setup);
        }
        return row;
      }),
    );
  }

  function showModel() {
    if (!ui.model) return;
    dialog(t('settings'), true);
    $('display-language').value = displayLanguage;
    $('connection-mode').value = ui.model.mode || 'custom';
    $('endpoint').value = ui.model.customEndpoint || ui.model.endpoint;
    $('host-setup').hidden = !ui.model.local;
    if (ui.model.local) showPlatformTools();
    $('key').value = '';
    showConnectionFields();
    feedback('settings-status', () => describe(ui.model.storageWarning || ui.model.connectionError || ui.model.serviceWarning), 'info');
    $('settings-fields').scrollTop = 0;
    $('display-language').focus();
  }

  function showConnectionFields() {
    const mode = $('connection-mode').value;
    const manual = mode === 'custom';
    const { model: profile = '', useImages = false } = ui.model.profiles?.[mode] || ui.model;
    const current = mode === (ui.model.mode || 'custom');
    const known = current ? (ui.model.modelProfiles || []).map((item) => item.id) : [];
    const profiles = [...new Set(profile ? [...known, profile] : known)];
    $('custom-connection').hidden = !manual;
    if (!manual) $('key').value = '';
    $('local-service-detail').hidden = manual;
    $('model-id').replaceChildren(new Option('', ''), ...profiles.map((id) => new Option(id, id)));
    $('model-id').value = profile;
    $('use-images').checked = useImages;
    refreshSettingsText();
    return service.load();
  }
  function refreshSettingsText() {
    $('dialog-title').textContent = t('settings');
    $('local-service-detail').textContent = ui.model.mode === 'local' && ui.model.connectionStatus === 'online' && ui.model.endpoint
      ? t('localServiceAddress', { url: ui.model.endpoint }) : t('localServiceHint');
    $('key').placeholder = (ui.model.customHasKey ?? ui.model.hasKey) ? t('keepToken') : t('enterToken');
    if ($('model-id').options[0]) $('model-id').options[0].textContent = t('defaultModel');
  }

  $('display-language').onchange = async (event) => {
    const select = event.currentTarget;
    select.disabled = true;
    try {
      const { language } = await api.setLanguage(select.value);
      changeLanguage(language);
    } catch (error) {
      select.value = displayLanguage;
      feedback('settings-status', () => describe(error.message), 'error');
    } finally {
      select.disabled = false;
    }
  };
  $('connection-mode').onchange = showConnectionFields;
  $('model-settings').onclick = showModel;
  $('diagnose-service').onclick = async () => {
    const button = $('diagnose-service');
    button.disabled = true;
    try {
      const checks = await api.diagnoseService();
      feedback('settings-status', () => checks.map(({ label, labelKey, status }) =>
        (labelKey ? t(labelKey) : nice(label)) + ' · ' + (status === 'ok' ? nice(status) : describe(status)),
      ).join(' | '), checks.some((check) => check.status !== 'ok') ? 'error' : 'success');
    } catch (error) {
      feedback('settings-status', () => describe(error.message), 'error');
    } finally {
      button.disabled = false;
    }
  };

  function showConnection() {
    $('service-warning').textContent = ui.model.serviceWarning && ui.model.connectionStatus === 'online'
      ? localized(issueMessages, ui.model.serviceWarning, ui.model.serviceWarning) : '';
    $('service-location').textContent = ui.model.mode === 'local'
      ? t('automaticLocal')
      : ui.model.local ? t('customLocal') : t('remoteService');
    $('service-location').title = ui.model.endpoint;
    $('emulator').hidden = !ui.model.local || !ui.model.macHost;
  }

  $('save-key').onclick = () => save(false);
  $('save-restart').onclick = () => save(true);
  async function save(restart) {
    if (restart && (!$('service-endpoint').reportValidity() || !$('service-context').reportValidity())) return;
    try {
      service.setSaving(true);
      if (restart) feedback('settings-status', () => t('restartingService'), 'info');
      const nextMode = $('connection-mode').value;
      const changed = nextMode !== (ui.model.mode || 'custom') ||
        (nextMode === 'custom' && (ui.model.endpoint !== $('endpoint').value.trim().replace(/\/$/, '') || !!$('key').value.trim()));
      const useImages = $('use-images').checked;
      ui.model = await api.saveSettings({
        mode: nextMode,
        endpoint: $('endpoint').value,
        model: $('model-id').value,
        useImages,
        key: $('key').value,
        ...(restart && { service: service.values() }),
      });
      if (changed) {
        states.clear();
        ui.devices = [];
        deviceList.antiIdle.connect(false);
        ui.selected = '';
        ui.androidSetup = null;
        ui.recorder?.reset();
        ui.guides?.reset();
        render();
      }
      $('key').value = '';
      showConnection();
      composer();
      if (restart) {
        // The reconnected event already refreshes devices and skills.
        await showConnectionFields();
        const warning = ui.model.storageWarning;
        const missingImages = useImages && !ui.model.useImages;
        feedback('settings-status', () => [
          t('serviceRestarted'), describe(warning), missingImages && t('imagesUnavailable'),
        ].filter(Boolean).join(' '), warning || missingImages ? 'error' : 'success');
        return;
      }
    } catch (e) {
      if (e.message === 'SERVICE_SETTINGS_SAVED_BUSY') await service.load();
      feedback('settings-status', () => describe(e.message), 'error');
      return;
    } finally {
      service.setSaving(false);
    }
    $('dialog').close();
    await rescan();
    if (ui.model.storageWarning) setStatus('scan-status', () => describe(ui.model.storageWarning));
    if (ui.workspaceMode === 'guide') await ui.guides.refresh();
  }
  $('dialog').onclose = () => {
    $('key').value = '';
    service.reset();
  };

  $('diagnose').onclick = () => {
    const id = ui.selected;
    return busy(id, async (s) => {
      const report = await api.probe(id);
      // A probe reports the new mode but issues no observation for a paused screenshot.
      if (s.frame && (!!report.visualFallback !== !!s.frame.visualFallback ||
          (s.blockedReason && report.controllable))) markFrame(id, null);
      s.diagnostic = report;
      const blocked = report.probes.find(p => blockedScreens.has(p.error));
      if (blocked) s.blockedReason = blocked.error;
      else if (report.controllable) s.blockedReason = undefined;
      if (ui.selected !== id) return;
      dialog(t('diagnostics'));
      const rows = [
        report.controllable ? t('deviceControllable') : t('deviceUncontrollable'),
        ...(report.controllable && report.visualFallback ? [t('visualModeHelp')] : []),
        ...report.probes.map(
          (p) =>
            nice(p.stage) +
            ' · ' +
            (p.ok ? nice('ok') : describe(p.error)) +
            (p.next && !Object.hasOwn(issueMessages, p.error) ? ' · ' + p.next : ''),
        ),
      ];
      const pending = report.unconfirmed.map(action =>
        element('p', t('pendingReview') + ' · ' + nice(action.action) + ' · ' + clock(action.dispatchedAt)));
      $('diagnostic-content').replaceChildren(...rows.map((v) => element('p', v)), ...pending);
    });
  };

  function translateSettings() {
    if (ui.model) showConnection();
    if (ui.model && $('dialog').open && !$('model-content').hidden) {
      refreshSettingsText();
      service.update();
      if (ui.model.local && platformEnvironment) renderPlatformTools(platformEnvironment);
    }
  }

  return { showPlatformTools, showConnection, showModel, translateSettings };
}
