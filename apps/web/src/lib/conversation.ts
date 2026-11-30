import type { AttachmentRef, Message, MessageContextRef } from '@mingle/contracts';

/** A stored message merged with any live streamed text, as the conversation renders it. */
export interface DisplayMessage { id: string; sessionId?: string; role: Message['role']; content: string; createdAt: string; kind?: string; runId?: string; live: boolean; attachments?: AttachmentRef[]; contextRefs?: MessageContextRef[] }

/** A short display-only excerpt for conversation navigation. */
export function conversationPreview(text: string, limit = 120) {
  return text.replace(/\s+/g, ' ').trim()
    .replace(/\b(?:api[_-]?key|token|secret|password|authorization|bearer)\s*[:=]\s*[^\s,;]{6,}/gi, '[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[redacted]')
    .replace(/:\/\/[^\s/:]+:[^\s/@]+@/g, '://[redacted]@').slice(0, limit);
}
