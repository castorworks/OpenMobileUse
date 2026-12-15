import type { SearchEvidence, SearchFailure, SearchRequest } from '../../features/search/verified-search.js';
import { conversationText, type ConversationLanguage } from './i18n.js';

export function searchFailureMessage(request: SearchRequest, failure: SearchFailure, language: ConversationLanguage = 'zh-CN') {
  if (failure.reason === 'SEARCH_LAYOUT_UNAVAILABLE') return conversationText(language, 'searchLayoutUnavailable');
  const field = failure.actual === undefined ? conversationText(language, 'searchFieldUnreadable')
    : conversationText(language, 'searchFieldActual', { query: failure.actual });
  const outcome = failure.reason === 'SEARCH_NOT_SUBMITTED' ? 'searchNotSubmitted'
    : request.firstResult ? 'firstResultUnconfirmed' : 'resultQueryUnconfirmed';
  return field + conversationText(language, outcome, { query: request.query });
}

export function searchReport(evidence: SearchEvidence, language: ConversationLanguage = 'zh-CN') {
  return conversationText(language, 'searchedFor', { query: evidence.query }) +
    (evidence.first ? conversationText(language, 'firstResult', { first: evidence.first })
      : conversationText(language, 'searchSubmitted'));
}
