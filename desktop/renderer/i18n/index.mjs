import { uiMessages, statusLabels } from './messages.mjs';
import { issueMessages } from './issues.mjs';

let displayLanguage = 'en';

function localized(table, key, fallback) {
  return Object.hasOwn(table, key) ? table[key][displayLanguage === 'zh-CN' ? 1 : 0] : fallback;
}

function t(key, values = {}) {
  return localized(uiMessages, key, key).replace(/\{(\w+)\}/g, (placeholder, name) => {
    const value = values[name];
    return Array.isArray(value) ? value.join(displayLanguage === 'zh-CN' ? '、' : ', ') : value ?? placeholder;
  });
}

function counted(key, count) {
  const form = displayLanguage === 'en' && count === 1 ? key + 'One' : key;
  return t(form, { count: new Intl.NumberFormat(displayLanguage).format(count) });
}

const nice = (value) => localized(statusLabels, value, localized(issueMessages, value, value || '—'));
const describe = (code) => {
  const message = localized(issueMessages, code);
  return message ? message + ' (' + code + ')' : code || '';
};
const clock = (time) => time ? new Date(time).toLocaleTimeString(displayLanguage, { hour12: displayLanguage === 'en' }) : '';

function translatePage(language, page = document) {
  displayLanguage = language === 'zh-CN' ? 'zh-CN' : 'en';
  page.documentElement.lang = displayLanguage;
  for (const node of page.querySelectorAll('[data-i18n]')) node.textContent = t(node.getAttribute('data-i18n'));
  for (const attribute of ['aria-label', 'title', 'placeholder', 'alt']) {
    for (const node of page.querySelectorAll('[data-i18n-' + attribute + ']')) {
      node.setAttribute(attribute, t(node.getAttribute('data-i18n-' + attribute)));
    }
  }
}

const runTitle = (run) => run.titleKey ? t(run.titleKey) : run.title;

export { uiMessages, issueMessages, t, localized, counted, displayLanguage, nice, describe, clock, runTitle, translatePage };
