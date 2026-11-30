import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { conversationPreview, type DisplayMessage } from '../lib/conversation';
import './message-jump-rail.css';

export function MessageJumpRail({ messages, onJump }: {
  messages: readonly DisplayMessage[];
  onJump: (id: string) => void;
}) {
  const turns = useMemo(() => {
    const items: { id: string; title: string; reply?: string }[] = [];
    for (const message of messages) {
      if (message.role === 'user') {
        items.push({
          id: message.id,
          title: conversationPreview(message.content, 88) || (message.attachments?.length ? 'Message with attachments' : 'Message'),
        });
      }
      if (message.role === 'assistant' && !message.live && items.length) {
        const turn = items.at(-1)!;
        turn.reply ||= conversationPreview(message.content, 170);
      }
    }
    return items;
  }, [messages]);
  const rail = useRef<HTMLElement>(null);
  const previewId = useId();
  const [focusId, setFocusId] = useState<string>();
  const [peek, setPeek] = useState<{ id: string; top: number } | null>(null);
  const preview = peek ? turns.find((turn) => turn.id === peek.id) : undefined;
  const tabId = turns.some((turn) => turn.id === focusId) ? focusId : turns[0]?.id;
  if (turns.length < 2) return null;

  const showPreview = (button: HTMLButtonElement, id: string) => {
    const bounds = rail.current?.getBoundingClientRect();
    if (!bounds) return;
    const marker = button.getBoundingClientRect();
    const top = Math.max(8, Math.min(bounds.height - 8, marker.top + marker.height / 2 - bounds.top));
    setPeek({ id, top });
  };

  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape' && peek) {
      event.preventDefault();
      event.stopPropagation();
      setPeek(null);
      return;
    }
    const buttons = Array.from(rail.current?.querySelectorAll('button') ?? []);
    const index = buttons.indexOf(event.currentTarget);
    const next = event.key === 'ArrowDown' ? buttons[index + 1]
      : event.key === 'ArrowUp' ? buttons[index - 1]
      : event.key === 'Home' ? buttons[0]
      : event.key === 'End' ? buttons.at(-1) : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus();
  };

  return <nav ref={rail} className="message-jump" aria-label="Jump to message"
    onPointerLeave={() => setPeek(null)}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPeek(null); }}>
    <ol className="message-jump__list" onWheel={() => setPeek(null)}>
      {turns.map((turn, index) => <li key={turn.id}>
        <button type="button" className="message-jump__marker" tabIndex={tabId === turn.id ? 0 : -1}
          aria-label={`Jump to message ${index + 1}. ${turn.title}`}
          aria-describedby={preview?.id === turn.id && turn.reply ? previewId : undefined}
          onPointerEnter={(event) => { if (event.pointerType !== 'touch') showPreview(event.currentTarget, turn.id); }}
          onFocus={(event) => {
            setFocusId(turn.id);
            showPreview(event.currentTarget, turn.id);
          }}
          onKeyDown={navigate}
          onClick={() => {
            setPeek(null);
            onJump(turn.id);
          }}>
          <span aria-hidden="true" />
        </button>
      </li>)}
    </ol>
    <div className="message-jump__hint" data-visible={Boolean(preview)} style={{ insetBlockStart: peek?.top }}>
      {preview ? <>
        <strong>{preview.title}</strong>
        {preview.reply ? <span id={previewId}>{preview.reply}</span> : null}
      </> : null}
    </div>
  </nav>;
}
