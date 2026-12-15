import { t, clock, runTitle, describe, nice, counted } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { runActive } from '../state.mjs';

export function createJournal(ui) {
  const { $, api, state } = ui;

  async function loadJournal(id, record) {
    record.loadingDetails = true;
    try {
      Object.assign(record, await api.runDetails(id, record.id), { summaryOnly: false });
    } catch (error) {
      record.historyError = error.message;
    } finally {
      record.loadingDetails = false;
      if (ui.selected === id && state().current === record) renderJournal();
    }
  }
  function renderJournal() {
    const s = state(),
      r = s.current;
    const options = s.history.filter((x) => x.id !== s.active?.id);
    if (s.active && s.active.mode !== 'chat') options.unshift(s.active);
    if (r?.summaryOnly && !r.loadingDetails && !r.historyError && ui.workspaceMode === 'script' &&
        !$('journal-content').hidden) void loadJournal(ui.selected, r);
    $('history').hidden = !options.length;
    $('history').replaceChildren(
      ...options.map((x) => new Option(clock(x.started) + ' · ' + runTitle(x), x.id)),
    );
    if (r) $('history').value = r.id;
    $('run-status').textContent = r ? nice(r.status) : t('idle');
    $('run-status').dataset.status = r?.status || '';
    const es = r?.events || [],
      result = r?.result;
    const lastPage = result?.evidence?.at(-1)?.page;
    $('result-message').textContent = r?.loadingDetails ? t('loadingDetails') : r
      ? [
          r.reason
            ? describe(r.reason)
            : lastPage === 'home'
              ? t('returnedToSettings')
              : runActive(r)
                ? t('executingRun', { title: runTitle(r) })
                : runTitle(r),
          result?.failedStep ? t('failedStep', { step: result.failedStep }) : '',
          result?.modelCalls !== undefined ? counted('modelCalls', result.modelCalls) : '',
          describe(r.historyError || r.cleanupError),
        ]
          .filter(Boolean)
          .join(' · ')
      : '';
    const reads = ['preflight', 'execution', 'verification'].map(
      (phase) =>
        es.find((e) => e.kind === 'evidence' && e.phase === phase && typeof e.bluetooth === 'boolean')
          ?.bluetooth,
    );
    $('readings').hidden = !reads.some((v) => v !== undefined);
    $('readings')
      .querySelectorAll('b')
      .forEach((b, i) => (b.textContent = reads[i] === undefined ? '—' : reads[i] ? t('on') : t('off')));
    $('events').replaceChildren(
      ...es
        .slice()
        .reverse()
        .map((e) => {
          const li = element('li');
          li.append(
            element(
              'span',
              [e.phase ? nice(e.phase) : '', nice(e.name), e.status ? nice(e.status) : '']
                .filter(Boolean)
                .join(' · '),
            ),
            element('time', clock(e.at)),
          );
          return li;
        }),
    );
    $('journal-empty').hidden = !!r;
  }

  function setJournal(expanded) {
    $('journal-content').hidden = !expanded;
    $('journal-toggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) renderJournal();
  }
  $('journal-toggle').onclick = () => setJournal($('journal-content').hidden);

  $('history').onchange = () => {
    const s = state();
    s.current = [s.active, ...s.history].find((x) => x?.id === $('history').value);
    if (s.current?.summaryOnly) s.current.historyError = undefined;
    renderJournal();
  };

  return { renderJournal, setJournal };
}
