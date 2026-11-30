import { useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { createPortal } from 'react-dom';
import type { GameView, JsonValue, MatchDecision, RoomView } from '../shared/platform.ts';
import { riskGame } from '../shared/risk-300.ts';
import { ApiError, api, useTask } from './api.ts';
import { CardActions, CardPlay } from './card-play.tsx';
import { Feedback, focusSection } from './components.tsx';
import { RiskPanel, RiskRound, RiskScores } from './risk-300.tsx';
import { matchQuery } from './routes.ts';

export interface GamePanelProps {
  view: GameView;
  revision: number;
  submit(move: JsonValue): void;
  busy: boolean;
  room: RoomView;
  decision?: MatchDecision;
  receivedAt: number;
}

const gamePanels: readonly {
  gameId: string;
  version: string;
  panel: ComponentType<GamePanelProps>;
  round: ComponentType<GamePanelProps>;
  scores: ComponentType<GamePanelProps>;
}[] = [
  { gameId: riskGame.id, version: riskGame.version, panel: RiskPanel, round: RiskRound, scores: RiskScores },
];

function gamePanelFor(game: RoomView['game']) {
  return gamePanels.find(({ gameId, version }) => gameId === game.id && version === game.version);
}

export function hasGameInformation(room: RoomView) {
  return !!room.match && !!gamePanelFor(room.game);
}

function DefaultGamePanel({ view, revision, submit, busy }: GamePanelProps) {
  return <>
    <p role="status">{view.summary}</p>
    {view.cardPlay && <CardPlay hand={view.cardPlay.hand} actions={view.actions} revision={revision} busy={busy} submit={submit} />}
    <CardActions hand={view.cardPlay?.hand ?? []} actions={view.actions} busy={busy} submit={submit} />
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

export function MatchPanel({ room, match, receivedAt, update, roundTarget, scoresTarget }: {
  room: RoomView;
  match: Extract<RoomView['match'], { status: 'active' }>;
  receivedAt: number;
  update(snapshot: RoomView): void;
  roundTarget: HTMLElement | null;
  scoresTarget: HTMLElement | null;
}) {
  const task = useMatchCommand<PendingMove, RoomView>(room, update, update);
  function submit(move: JsonValue) {
    task.submit({ action: 'move', matchId: match.id, presenceGeneration: room.viewerPresenceGeneration, move });
  }

  const presentation = gamePanelFor(room.game);
  const GamePanel = presentation?.panel ?? DefaultGamePanel;
  const props = {
    view: match.view, revision: room.revision, room, receivedAt, decision: match.decision,
    submit, busy: task.busy || !!task.pending,
  };
  return <>
    <div className="room-table">
      <section className={presentation ? 'match-panel game-match-panel' : 'panel listing match-panel'}
        id="game-table" tabIndex={-1} aria-labelledby="match-heading">
        <header className={presentation ? 'risk-visually-hidden' : 'match-heading'}>
          <h2 id="match-heading">对局</h2>
          {!presentation && <button className="soft-button match-information-link" type="button" onClick={() => focusSection('room-information')}>房间信息</button>}
        </header>
        <Feedback error={task.error} />
        <GamePanel {...props} />
        {task.pending && !task.busy && <button className="soft-button match-retry" type="button" onClick={task.retry}>重试操作</button>}
      </section>
    </div>
    {presentation && roundTarget && createPortal(<presentation.round {...props} />, roundTarget)}
    {presentation && scoresTarget && createPortal(<presentation.scores {...props} />, scoresTarget)}
  </>;
}
