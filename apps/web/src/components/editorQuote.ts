export interface SelectionScope {
  tabKey: string;
  tabProjectId: string;
  tabSessionId: string | null;
  activeProjectId: string | null;
  activeSessionId: string | null;
  centerTab: string;
  sessionProjectId?: string;
  parentSessionId?: string | null;
  isGroupAnchor?: boolean;
}

export function canQuoteIntoActiveDraft(scope: SelectionScope): scope is SelectionScope & { tabSessionId: string; activeSessionId: string } {
  return Boolean(scope.tabSessionId && scope.activeSessionId === scope.tabSessionId && scope.activeProjectId === scope.tabProjectId && scope.centerTab === scope.tabKey && scope.sessionProjectId === scope.tabProjectId && !scope.parentSessionId && !scope.tabSessionId.startsWith('proxy_') && !scope.isGroupAnchor);
}

function codeSpan(value: string): string {
  let longest = 0;
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  const padding = value.startsWith('`') || value.endsWith('`') || (value.startsWith(' ') && value.endsWith(' ')) ? ' ' : '';
  return `${fence}${padding}${value}${padding}${fence}`;
}

export function formatSelectionQuote(path: string, startLine: number, endLine: number, selectedText: string): string {
  let longestFence = 2;
  for (const match of selectedText.matchAll(/`+/g)) longestFence = Math.max(longestFence, match[0].length);
  const fence = '`'.repeat(longestFence + 1);
  const lineLabel = startLine === endLine ? `line ${startLine}` : `lines ${startLine}–${endLine}`;
  return `Selection from ${codeSpan(JSON.stringify(path))} (${lineLabel}):\n\n${fence}\n${selectedText}\n${fence}`;
}

export function appendSelectionQuote(draft: string, quote: string): string {
  return draft ? `${draft}${draft.endsWith('\n') ? '\n' : '\n\n'}${quote}` : quote;
}
