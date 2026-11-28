import { useEffect, useState } from 'react';
import type { ComponentType } from 'react';
import type { GameView, JsonValue, RoomView } from '../shared/platform.ts';
import { ApiError, api, useTask } from './api.ts';
import { Feedback } from './components.tsx';
import { outcomeLabels, rememberResult } from './results.ts';

interface GamePanelProps {
  view: GameView;
  submit(move: JsonValue): void;
  busy: boolean;
}

const gamePanels: readonly { gameId: string; version: string; panel: ComponentType<GamePanelProps> }[] = [];

function DefaultGamePanel({ view, submit, busy }: GamePanelProps) {
  return <>
    <p role="status">{view.summary}</p>
    <div className="room-actions">
      {view.actions.map(({ id, label, move }) => <button key={id} className="primary" type="button" disabled={busy}
        onClick={() => submit(move)}>{label}</button>)}
    </div>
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

export function MatchPanel({ room, match, update }: {
  room: RoomView;
  match: NonNullable<RoomView['match']>;
  update(snapshot: RoomView): void;
}) {
  const task = useTask();
  const [pending, setPending] = useState<PendingMove>();
  const result = match.status === 'finished' ? match.result : undefined;
  const recordLocally = match.status === 'finished' && match.recordLocally;

  useEffect(() => {
    if (result && recordLocally) rememberResult(room.viewerId, result);
  }, [room.viewerId, result, recordLocally]);

  function send(command: PendingMove) {
    void task.run(async () => {
      setPending(command);
      try {
        const next = await api<RoomView>(`/rooms/${room.id}/actions`, 'POST', command);
        update(next);
        setPending(undefined);
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) {
          setPending(undefined);
          if (error.code === 'STALE_REVISION') {
            await api<RoomView>(`/rooms/${room.id}`).then(update).catch(() => {});
          }
          throw error;
        }
        throw new Error('未能确认操作结果，可以重试同一条操作。', { cause: error });
      }
    });
  }

  function submit(move: JsonValue) {
    if (task.busy || pending || match.status !== 'active') return;
    send({ action: 'move', commandId: commandId(), expectedRevision: room.revision, move });
  }

  const GamePanel = gamePanels.find(({ gameId, version }) => gameId === room.game.id && version === room.game.version)?.panel ?? DefaultGamePanel;
  return <section className="panel listing match-panel" aria-labelledby="match-heading">
    <h2 id="match-heading">对局</h2>
    <Feedback error={task.error} />
    <GamePanel view={match.view} submit={submit} busy={task.busy || !!pending || match.status === 'finished'} />
    {pending && !task.busy && <button className="soft-button" type="button" onClick={() => send(pending)}>重试操作</button>}
    {result && <p role="status">本局{outcomeLabels[result.outcome]}</p>}
  </section>;
}
