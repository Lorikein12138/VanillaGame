import { useState } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { GameSummary, RoomView, RoomVisibility } from '../shared/platform.ts';
import { field } from './api.ts';
import { Dropdown } from './components.tsx';

const visibilityOptions = [
  { value: 'public', label: '公开' },
  { value: 'private', label: '私密' },
] as const;

export function RoomSettings({ game, room, defaultName, busy, onSave }: {
  game: GameSummary;
  room?: RoomView;
  defaultName?: string;
  busy: boolean;
  onSave: (value: { name: string; visibility: RoomVisibility; capacity: number }) => void;
}) {
  const [visibility, setVisibility] = useState<RoomVisibility>(room?.visibility ?? 'public');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onSave({ name: field(data, 'name'), visibility, capacity: Number(field(data, 'capacity')) });
  }

  return <form onSubmit={submit}>
    <fieldset disabled={busy}>
      <label className="field">房间名称
        <input name="name" required maxLength={limits.name} defaultValue={room?.name ?? defaultName ?? game.name} />
      </label>
      <div className="field-row">
        <Dropdown label="可见范围" value={visibility} options={visibilityOptions} onChange={setVisibility} />
        <label className="field">座位数
          <input type="number" name="capacity" inputMode="numeric" min={Math.max(game.minPlayers, room?.members.length ?? 1)}
            max={game.maxPlayers} required defaultValue={room?.capacity ?? game.maxPlayers} />
        </label>
      </div>
      <button className="primary" type="submit">{room ? '保存房间设置' : '创建房间'}</button>
    </fieldset>
  </form>;
}
