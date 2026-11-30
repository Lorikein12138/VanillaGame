import { useId } from 'react';
import type { FormEvent } from 'react';
import type { FeedbackContent } from './api.ts';
import type { GameOptionDefinition, GameOptions, GameOptionValues } from '../shared/platform.ts';
import { Dropdown, Feedback, LoadingIndicator } from './components.tsx';

function OptionField({ definition, value, onChange }: {
  definition: GameOptionDefinition;
  value: GameOptionValues[string];
  onChange: (value: GameOptionValues[string]) => void;
}) {
  const id = useId();
  const { label, description } = definition;
  const help = description ? id : undefined;
  return <div className="game-option-field">
    {definition.type === 'boolean' && <label className="check-field">
      <input type="checkbox" checked={value === true} aria-describedby={help} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>}
    {definition.type === 'enum' && <Dropdown label={label} value={String(value)} options={definition.choices}
      onChange={onChange} describedBy={help} />}
    {definition.type === 'integer' && <label className="field">{label}
      <input type="number" inputMode="numeric" min={definition.min} max={definition.max} step={1} required value={String(value)}
        aria-describedby={help} onChange={(event) => onChange(event.target.value)} />
    </label>}
    {description && <p className="field-help" id={id}>{description}</p>}
  </div>;
}

export function SavedGameOptions({ options }: { options: GameOptions }) {
  return <section className="saved-game-options" aria-labelledby="saved-game-options">
    <h3 id="saved-game-options">已保存的玩法</h3>
    <dl>{options.definitions.map((definition) => {
      const value = options.values[definition.key];
      return <div key={definition.key}>
        <dt>{definition.label}</dt>
        <dd>{definition.type === 'boolean' ? (value ? '开启' : '关闭')
          : definition.type === 'enum' ? definition.choices.find((choice) => choice.value === value)?.label : value}</dd>
      </div>;
    })}</dl>
  </section>;
}

export function GameOptionsEditor({ definitions, values, busy, saving, dirty, stale, error, notice, onChange, onSave, onReset }: {
  definitions: GameOptions['definitions'];
  values: GameOptionValues;
  busy: boolean;
  saving: boolean;
  dirty: boolean;
  stale: boolean;
  error: FeedbackContent;
  notice: FeedbackContent;
  onChange: (key: string, value: GameOptionValues[string]) => void;
  onSave: () => void;
  onReset: () => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && dirty && !stale) onSave();
  }

  return <section className="panel form-panel room-game-settings" aria-labelledby="game-settings">
    <h2 id="game-settings">游戏设置</h2>
    <p className="description">开局采用已保存的设置。更改后，其他玩家需要重新准备。</p>
    <form onSubmit={submit} noValidate>
      <fieldset disabled={busy}>
        {definitions.map((definition) => <OptionField key={definition.key} definition={definition}
          value={values[definition.key]} onChange={(value) => onChange(definition.key, value)} />)}
        <Feedback error={error} notice={!dirty && !saving ? notice : undefined} />
        {saving ? <LoadingIndicator message="正在保存游戏设置…" inline />
          : dirty && <p className="description" role="status">{stale ? '房间规则已更新，请载入当前设置后再编辑。' : '游戏设置有未保存的更改。'}</p>}
        <div className="room-actions">
          <button className="primary" type="submit" disabled={!dirty || stale}>保存游戏设置</button>
          {dirty && <button className="soft-button" type="button" onClick={onReset}>{stale ? '载入当前设置' : '还原设置'}</button>}
        </div>
      </fieldset>
    </form>
  </section>;
}
