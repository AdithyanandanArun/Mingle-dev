import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type UIEvent } from 'react';
import { conversationPreview, type DisplayMessage } from '../lib/conversation';
import './message-jump-rail.css';

interface Turn { id: string; title: string }
type Fade = 'none' | 'top' | 'bottom' | 'both';

function fadeFor(list: HTMLElement): Fade {
  const top = list.scrollTop > 1;
  const bottom = list.scrollTop + list.clientHeight < list.scrollHeight - 1;
  return top && bottom ? 'both' : top ? 'top' : bottom ? 'bottom' : 'none';
}

// Scrolls only the given container so the child at index is visible. Never uses scrollIntoView,
// which would also move the conversation.
function revealRow(container: HTMLElement | null, index: number) {
  const row = container?.children[index];
  if (!container || !(row instanceof HTMLElement)) return;
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  if (top < container.scrollTop) container.scrollTop = Math.max(0, top - 4);
  else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight + 4;
}

// Binary search over the user turns in document order: the last one whose top is at or above 40% of the
// viewport. At the bottom of the conversation the last turn wins. Turns that are not rendered are skipped.
function currentTurnId(scroller: HTMLElement, ids: ReadonlySet<string>): string | undefined {
  const nodes = Array.from(scroller.querySelectorAll<HTMLElement>('[data-message-id]'))
    .filter((node) => ids.has(node.dataset.messageId ?? ''));
  if (!nodes.length) return undefined;
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 4) return nodes.at(-1)?.dataset.messageId;
  const line = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.4;
  let low = 0;
  let high = nodes.length - 1;
  let found = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (nodes[mid].getBoundingClientRect().top <= line) { found = mid; low = mid + 1; }
    else high = mid - 1;
  }
  return nodes[found].dataset.messageId;
}

export function MessageJumpRail({ messages, onJump }: {
  messages: readonly DisplayMessage[];
  onJump: (id: string) => void;
}) {
  const turns = useMemo<Turn[]>(() => messages.flatMap((message): Turn[] => message.role === 'user' ? [{
    id: message.id,
    title: conversationPreview(message.content, 88) || (message.attachments?.length ? 'Message with attachments' : 'Message'),
  }] : []), [messages]);
  const nav = useRef<HTMLElement>(null);
  const ticks = useRef<HTMLOListElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [trackedId, setTrackedId] = useState<string>();
  const [focusId, setFocusId] = useState<string>();
  const [hintId, setHintId] = useState<string>();
  const [dismissed, setDismissed] = useState(false);
  const [fade, setFade] = useState<Fade>('none');
  const activeId = turns.some((turn) => turn.id === trackedId) ? trackedId : turns.at(-1)?.id;
  const activeIndex = turns.findIndex((turn) => turn.id === activeId);
  const tabId = turns.some((turn) => turn.id === focusId) ? focusId : activeId;

  // Track the turn in view. Passive scroll listener, one rAF per frame, and a ResizeObserver for layout changes.
  useEffect(() => {
    const scroller = nav.current?.parentElement?.querySelector<HTMLElement>(':scope > .chat__scroll');
    if (!scroller) return;
    const ids = new Set(turns.map((turn) => turn.id));
    let frame = 0;
    const measure = () => {
      frame = 0;
      const id = currentTurnId(scroller, ids);
      if (id) setTrackedId(id);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(scroller);
    scroller.addEventListener('scroll', schedule, { passive: true });
    schedule();
    return () => {
      scroller.removeEventListener('scroll', schedule);
      resizeObserver.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [turns]);

  // Keep the current tick visible on the rail and the current row visible in the card.
  useEffect(() => {
    revealRow(ticks.current, activeIndex);
    revealRow(panel.current, activeIndex);
    if (ticks.current) setFade(fadeFor(ticks.current));
  }, [activeIndex, turns.length]);

  if (turns.length < 2) return null;

  // Opening the card always shows the current row; hovering ticks afterwards only moves the card for that tick.
  const openCard = () => {
    setDismissed(false);
    revealRow(panel.current, activeIndex);
  };

  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
      return;
    }
    const buttons = Array.from(nav.current?.querySelectorAll<HTMLButtonElement>('.message-jump__marker') ?? []);
    const index = buttons.indexOf(event.currentTarget);
    const next = event.key === 'ArrowDown' ? buttons[index + 1]
      : event.key === 'ArrowUp' ? buttons[index - 1]
      : event.key === 'Home' ? buttons[0]
      : event.key === 'End' ? buttons.at(-1) : undefined;
    if (!next) return;
    event.preventDefault();
    setDismissed(false);
    next.focus();
  };

  return <nav ref={nav} className="message-jump" aria-label="Jump to message" data-dismissed={dismissed}
    onPointerEnter={openCard}
    onPointerLeave={() => setHintId(undefined)}
    onFocus={(event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) openCard();
    }}
    onBlur={(event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setHintId(undefined);
      setDismissed(false);
    }}>
    <ol ref={ticks} className="message-jump__ticks" data-fade={fade}
      onScroll={(event: UIEvent<HTMLOListElement>) => setFade(fadeFor(event.currentTarget))}>
      {turns.map((turn, index) => <li key={turn.id}>
        <button type="button" className="message-jump__marker" tabIndex={tabId === turn.id ? 0 : -1}
          aria-label={`Jump to message ${index + 1}. ${turn.title}`}
          data-current={turn.id === activeId}
          onPointerEnter={(event: PointerEvent<HTMLButtonElement>) => {
            if (event.pointerType === 'touch') return;
            setDismissed(false);
            setHintId(turn.id);
            revealRow(panel.current, index);
          }}
          onFocus={() => {
            setFocusId(turn.id);
            setHintId(turn.id);
            revealRow(panel.current, index);
          }}
          onKeyDown={navigate}
          onClick={() => {
            setDismissed(true);
            onJump(turn.id);
          }}>
          <span aria-hidden="true" />
        </button>
      </li>)}
    </ol>
    <div ref={panel} className="message-jump__card" aria-hidden="true">
      {turns.map((turn) => <button key={turn.id} type="button" tabIndex={-1} className="message-jump__row"
        data-current={turn.id === activeId} data-hint={turn.id === hintId}
        onPointerEnter={() => setHintId(turn.id)}
        onClick={() => {
          setDismissed(true);
          onJump(turn.id);
        }}>{turn.title}</button>)}
    </div>
  </nav>;
}
