import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { limits, validRoomName } from '../shared/platform.ts';
import type { GameSummary, RoomView, RoomVisibility } from '../shared/platform.ts';
import { field } from './api.ts';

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
  const [name, setName] = useState(room?.name ?? defaultName ?? game.name);
  const [nameTouched, setNameTouched] = useState(false);
  const [composing, setComposing] = useState(false);
  const nameHelp = useId();
  const visibilityHelp = useId();
  const invalidName = !validRoomName(name);
  const showNameError = invalidName && !composing && (nameTouched || name.trim().length > 0);
  const minCapacity = Math.max(game.minPlayers, ...(room?.members.map(({ seat }) => seat) ?? []));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (invalidName || composing) {
      setNameTouched(true);
      const input = event.currentTarget.elements.namedItem('name');
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    const data = new FormData(event.currentTarget);
    onSave({ name: name.trim(), visibility, capacity: Number(field(data, 'capacity')) });
  }

  return <form className="room-settings-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      <label className="field">房间名称
        <input name="name" required value={name} onChange={(event) => setName(event.currentTarget.value)}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={(event) => { setComposing(false); setName(event.currentTarget.value); }}
          aria-describedby={nameHelp} aria-invalid={showNameError || undefined} />
      </label>
      <p className="field-help room-name-help" id={nameHelp} data-invalid={showNameError || undefined}>
        {showNameError ? `请输入 1–${limits.roomName} 个字符。` : `最多 ${limits.roomName} 个字符，汉字按一个计。`}
      </p>
      <div className="room-settings-options">
        <fieldset className="field room-visibility" aria-describedby={visibilityHelp}>
          <legend>可见范围</legend>
          <div>{visibilityOptions.map(({ value, label }) => <label key={value}>
            <input type="radio" name="visibility" value={value} checked={visibility === value} onChange={() => setVisibility(value)} />
            <span>{label}</span>
          </label>)}</div>
          <p className="field-help" id={visibilityHelp}>{visibility === 'public' ? '其他玩家可从大厅加入。' : '其他玩家凭邀请码加入。'}</p>
        </fieldset>
        <label className="field room-capacity">座位数
          <input type="number" name="capacity" inputMode="numeric" min={minCapacity}
            max={game.maxPlayers} required defaultValue={room?.capacity ?? game.maxPlayers} />
        </label>
      </div>
      <button className="primary" type="submit">{room ? '保存房间设置' : '创建房间'}</button>
    </fieldset>
  </form>;
}
