import { describe, t } from '../i18n/index.mjs';

const address = (value = '') => value.trim().replace(/\/$/, '');

export function createServiceEditor(ui) {
  const { $, api } = ui;
  let saved, loadError, loading, saving;
  const key = $('service-key');
  const clearKey = $('clear-service-key');

  function values() {
    const context = $('service-context');
    return {
      endpoint: $('service-endpoint').value,
      model: $('service-model').value,
      key: key.value,
      clearKey: clearKey.checked,
      contextTokens: context.value === '' ? undefined : context.valueAsNumber,
      allowImages: $('service-images').checked,
    };
  }

  function updateSource(draft) {
    const source = $('service-source');
    if (ui.model.mode !== 'local') source.textContent = t('connectLocalFirst');
    else if (loadError) source.textContent = describe(loadError);
    else if (!saved) source.textContent = t('loadingServiceSettings');
    else if (saved.profilesFromEnv) source.textContent = t('profilesFromEnvironment');
    else {
      source.textContent = saved.modelFromEnv || saved.imagesFromEnv || saved.contextFromEnv
        ? t('serviceFromEnvironment') : t('modelEndpointHint');
      const changed = address(saved.endpoint) !== address(draft.endpoint);
      const keep = saved.hasKey && !changed;
      $('clear-key-row').hidden = saved.modelFromEnv || !keep;
      $('key-change').hidden = !saved.hasKey || !changed;
      key.placeholder = saved.modelFromEnv && keep ? t('hostModelKey')
        : t(keep && !clearKey.checked ? 'keepModelKey' : 'optional');
    }
  }

  function update() {
    const mode = $('connection-mode').value;
    const local = mode === 'local';
    const editable = local && saved && !saved.profilesFromEnv;
    const current = mode === ui.model.mode && (local || address($('endpoint').value) === address(ui.model.endpoint));
    const profiles = current ? ui.model.modelProfiles || [] : [];
    const id = $('model-id').value;
    const selected = id ? profiles.find(item => item.id === id) : profiles[0];
    const denied = selected?.allowsImages === false;
    const wantsImages = $('use-images').checked;
    const draft = values();
    const dirty = editable && (!!draft.key || draft.clearKey || $('service-context').validity.badInput ||
      ['endpoint', 'model', 'contextTokens', 'allowImages'].some(name => saved[name] !== draft[name]));
    $('service-settings').hidden = !local;
    $('service-editor').hidden = !editable;
    if (local) updateSource(draft);

    const blocked = wantsImages && (denied || (dirty && !draft.allowImages));
    let hint = denied ? 'imagesDenied' : selected?.allowsImages ? 'imagesAllowed' : 'imagesHint';
    if (blocked) {
      if (editable && draft.allowImages) hint = 'restartForImages';
      else if (editable && !saved.imagesFromEnv) hint = 'enableServiceImages';
      else hint = 'chooseImageProfile';
    }
    const warning = $('images-hint');
    warning.textContent = hint === 'imagesAllowed' && selected.locatorProfile
      ? t('imagesWithLocator', { model: selected.id, locator: selected.locatorProfile })
      : t(hint);
    warning.dataset.tone = blocked ? 'warning' : '';

    $('save-key').hidden = !!dirty;
    $('save-key').disabled = saving || (wantsImages && denied);
    $('save-restart').hidden = !editable;
    $('save-restart').className = dirty || (wantsImages && denied) ? 'primary' : 'outline';
    $('save-restart').disabled = saving || (wantsImages && !draft.allowImages);
  }

  function reset() {
    loading = saved = loadError = undefined;
    key.value = '';
    clearKey.checked = false;
    $('service-images').checked = false;
  }

  async function load() {
    reset();
    update();
    if ($('connection-mode').value !== 'local' || ui.model.mode !== 'local') return;
    const request = api.serviceSettings();
    loading = request;
    try {
      const settings = await request;
      if (loading !== request) return;
      saved = settings;
      $('service-endpoint').value = settings.endpoint;
      $('service-model').value = settings.model;
      $('service-context').value = settings.contextTokens ?? '';
      $('service-images').checked = settings.allowImages;
      $('service-endpoint').disabled = $('service-model').disabled = key.disabled = settings.modelFromEnv;
      $('service-context').disabled = settings.contextFromEnv;
      $('service-images').disabled = settings.imagesFromEnv;
    } catch (error) {
      if (loading !== request) return;
      loadError = error.message;
    }
    update();
  }

  $('service-editor').oninput = event => {
    if (event.target === clearKey && clearKey.checked) key.value = '';
    if (event.target === key || event.target === $('service-endpoint')) clearKey.checked = false;
    update();
  };
  $('use-images').onchange = $('model-id').onchange = $('endpoint').oninput = update;

  function setSaving(value) {
    saving = value;
    $('settings-fields').inert = value;
    $('dialog').querySelector('.dialog-close').disabled = value;
    $('diagnose-service').disabled = value;
    update();
  }
  $('dialog').oncancel = event => { if (saving) event.preventDefault(); };

  return { load, reset, update, setSaving, values };
}
