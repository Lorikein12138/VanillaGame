import { useEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import type { GameView, JsonValue, MatchDecision, RoomView } from '../shared/platform.ts';
import { riskGame } from '../shared/risk-300.ts';
import { ApiError, api, useTask } from './api.ts';
import { CardActions, CardPlay } from './card-play.tsx';
import { Feedback } from './components.tsx';
import { outcomeLabels, rememberResult } from './results.ts';
import { RiskPanel } from './risk-300.tsx';

export interface GamePanelProps {
  view: GameView;
  revision: number;
  submit(move: JsonValue): void;
  busy: boolean;
  members: RoomView['members'];
  viewerId: string;
  decision?: MatchDecision;
}

const gamePanels: readonly { gameId: string; version: string; panel: ComponentType<GamePanelProps> }[] = [
  { gameId: riskGame.id, version: riskGame.version, panel: RiskPanel },
];

function DefaultGamePanel({ view, revision, submit, busy }: GamePanelProps) {
  return <>
    <p role="status">{view.summary}</p>
    {view.cardPlay && <CardPlay hand={view.cardPlay.hand} actions={view.actions} revision={revision} busy={busy} submit={submit} />}
    <CardActions hand={view.cardPlay?.hand ?? []} actions={view.actions} busy={busy} submit={submit} />
  </>;
}

interface PendingMove {
  action: 'move';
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

export function useMatchCommand<Command extends VersionedCommand, Response>(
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
              await api<RoomView>(`/rooms/${room.id}`).then(update).catch(() => {});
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

export function MatchPanel({ room, match, update }: {
  room: RoomView;
  match: NonNullable<RoomView['match']>;
  update(snapshot: RoomView): void;
}) {
  const task = useMatchCommand<PendingMove, RoomView>(room, update, update);
  const result = match.status === 'finished' ? match.result : undefined;
  const recordLocally = match.status === 'finished' && match.recordLocally;

  useEffect(() => {
    if (result && recordLocally) rememberResult(room.viewerId, result);
  }, [room.viewerId, result, recordLocally]);

  function submit(move: JsonValue) {
    if (match.status === 'active') task.submit({ action: 'move', move });
  }

  const GamePanel = gamePanels.find(({ gameId, version }) => gameId === room.game.id && version === room.game.version)?.panel ?? DefaultGamePanel;
  return <section className="panel listing match-panel" aria-labelledby="match-heading">
    <h2 id="match-heading">对局</h2>
    <Feedback error={task.error} />
    <GamePanel view={match.view} revision={room.revision} members={room.members} viewerId={room.viewerId}
      decision={match.status === 'active' ? match.decision : undefined}
      submit={submit} busy={task.busy || !!task.pending || match.status === 'finished'} />
    {task.pending && !task.busy && <button className="soft-button" type="button" onClick={task.retry}>重试操作</button>}
    {result && <p role="status">本局{outcomeLabels[result.outcome]}</p>}
  </section>;
}
