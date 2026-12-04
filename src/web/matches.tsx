import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import type { GameView, JsonValue, MatchDecision, MatchView, RoomView } from '../shared/platform.ts';
import { legacyRiskGame, riskGame } from '../shared/risk-300.ts';
import { ApiError, api, useTask } from './api.ts';
import { CardActions, CardPlay } from './card-play.tsx';
import { Feedback, LoadingIndicator } from './components.tsx';
import type { RiskMotionBatch } from './risk-notices.ts';
import { matchQuery } from './routes.ts';

export interface GamePanelProps {
  view: GameView;
  revision: number;
  submit(move: JsonValue): void;
  busy: boolean;
  room: RoomView;
  active: boolean;
  decision?: MatchDecision;
  receivedAt: number;
}

const RiskPresentation = lazy(() => import('./risk-300.tsx').then((module) => ({ default: module.RiskPresentation })));

function isRiskGame(game: RoomView['game']) {
  return game.id === riskGame.id && (game.version === riskGame.version || game.version === legacyRiskGame.version);
}

export function hasGameInformation(room: RoomView) {
  const details = room.match?.view.details;
  return isRiskGame(room.game) && !!details && typeof details === 'object' && 'round' in details && Array.isArray(details.seats);
}

function DefaultGamePanel({ view, revision, submit, busy }: GamePanelProps) {
  return <>
    <div className="match-turn">
      <p className="match-current" role="status">{view.summary}</p>
      <CardActions hand={view.cardPlay?.hand ?? []} actions={view.actions} busy={busy} submit={submit} />
    </div>
    {view.cardPlay && <CardPlay hand={view.cardPlay.hand} actions={view.actions} revision={revision} busy={busy} submit={submit} />}
  </>;
}

interface PendingMove {
  action: 'move';
  matchId: string;
  presenceGeneration: number;
  commandId: string;
  expectedRevision: number;
  move: JsonValue;
}

function commandId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface VersionedCommand {
  commandId: string;
  expectedRevision: number;
}

function useMatchCommand<Command extends VersionedCommand, Response>(
  room: RoomView, update: (snapshot: RoomView) => void, onResult: (result: Response) => void,
) {
  const task = useTask();
  const [pending, setPending] = useState<Command>();
  const commandState = useRef<{ sending: boolean; pending?: Command }>({ sending: false });

  async function send(command: Command) {
    if (commandState.current.sending || task.busy) return;
    commandState.current.sending = true;
    try {
      await task.run(async () => {
        commandState.current.pending = command;
        setPending(command);
        try {
          const next = await api<Response>(`/rooms/${room.id}/actions`, 'POST', command);
          onResult(next);
          commandState.current.pending = undefined;
          setPending(undefined);
        } catch (error) {
          if (error instanceof ApiError && error.status < 500) {
            commandState.current.pending = undefined;
            setPending(undefined);
            if (error.code === 'STALE_REVISION') {
              const matchId = room.match!.id;
              const query = matchQuery({ matchId, presenceGeneration: room.viewerPresenceGeneration });
              await api<RoomView>(`/rooms/${room.id}?${query}`).then(update).catch(() => {});
            }
            throw error;
          }
          throw new Error('未能确认操作结果，可以重试同一条操作。', { cause: error });
        }
      });
    } finally {
      commandState.current.sending = false;
    }
  }

  return { error: task.error, busy: task.busy, pending,
    retry: () => {
      const command = commandState.current.pending;
      if (command) void send(command);
    },
    submit: (data: Omit<Command, keyof VersionedCommand>) => {
      if (!commandState.current.pending) {
        void send({ ...data, commandId: commandId(), expectedRevision: room.revision } as Command);
      }
    },
  };
}

export function MatchPanel({ room, match, receivedAt, update, motion }: {
  room: RoomView;
  match: MatchView;
  receivedAt: number;
  update(snapshot: RoomView): void;
  motion?: RiskMotionBatch;
}) {
  const task = useMatchCommand<PendingMove, RoomView>(room, update, update);
  const active = match.status === 'active';
  const panel = useRef<HTMLElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const actionFocus = useRef<{ element: Element | null; watch: AbortController } | undefined>(undefined);
  const commandError = task.pending && task.error;

  function watchActionFocus() {
    actionFocus.current?.watch.abort();
    actionFocus.current = undefined;
    const element = document.activeElement;
    if (element !== document.body && !panel.current?.contains(element)) return;
    const watch = new AbortController();
    actionFocus.current = { element, watch };
    document.addEventListener('focusin', (event) => {
      if (event.target !== element && event.target !== document.body) watch.abort();
    }, { signal: watch.signal });
    document.addEventListener('pointerdown', (event) => {
      if (event.target instanceof Node && (element === document.body || !element?.contains(event.target))) watch.abort();
    }, { signal: watch.signal, capture: true });
    window.addEventListener('blur', () => watch.abort(), { signal: watch.signal });
  }

  useLayoutEffect(() => () => actionFocus.current?.watch.abort(), []);
  useLayoutEffect(() => {
    const origin = actionFocus.current;
    if (!origin || (active && task.pending && (task.busy || !commandError))) return;
    actionFocus.current = undefined;
    const moved = origin.watch.signal.aborted;
    origin.watch.abort();
    const focused = document.activeElement;
    const button = retryButton.current;
    if (!active || !commandError || moved || !button || !document.hasFocus()
      || (focused !== origin.element && focused !== document.body)
      || document.querySelector('dialog[open], [popover]:popover-open:not(.notice-layer)')) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
  }, [active, commandError, task.busy, task.pending]);

  function submit(move: JsonValue) {
    if (!active || task.busy || task.pending) return;
    watchActionFocus();
    task.submit({ action: 'move', matchId: match.id, presenceGeneration: room.viewerPresenceGeneration, move });
  }

  const presentation = hasGameInformation(room);
  const props = {
    view: match.view, revision: room.revision, room, receivedAt, active, decision: active ? match.decision : undefined,
    submit, busy: !active || task.busy || !!task.pending,
  };
  const commandStatus = active && (task.busy || task.pending) && <div className="match-command-status">
    {task.busy ? <LoadingIndicator message="正在确认操作…" inline /> : task.pending && <>
      {commandError && <p className="match-command-error" role="alert">
        {typeof commandError === 'string' ? commandError : commandError.text}
      </p>}
      <button className="soft-button match-retry" type="button" ref={retryButton} onClick={() => {
        watchActionFocus();
        task.retry();
      }}>重试操作</button>
    </>}
  </div>;
  return <section ref={panel} className={presentation ? 'match-panel game-match-panel' : 'panel match-panel generic-match-panel'} id="game-table"
    tabIndex={-1} aria-labelledby="match-heading" aria-busy={task.busy || undefined}>
    <header className={presentation ? 'loading-text' : 'match-heading'}><h2 id="match-heading">对局</h2></header>
    {active && <Feedback error={task.pending ? undefined : task.error} />}
    {presentation ? <Suspense fallback={<LoadingIndicator message="正在加载牌桌…" />}>
      <RiskPresentation {...props} motion={motion} commandStatus={commandStatus} />
    </Suspense> : <>{commandStatus}<DefaultGamePanel {...props} /></>}
  </section>;
}
