import { useEffect, useState } from 'react';
import { riskDecisionSeconds, riskGoal, riskSpecials } from '../shared/risk-300.ts';
import type { RiskCard, RiskSeat, RiskTable } from '../shared/risk-300.ts';
import type { GamePanelProps } from './matches.tsx';
import cardBack from './assets/risk-300/back.webp';
import felt from './assets/risk-300/table.webp';
import './risk-300.css';

const illustrations = import.meta.glob<string>('./assets/risk-300/*.webp', { eager: true, import: 'default' });

function RiskCardFace({ value, large = false }: { value: RiskCard; large?: boolean }) {
  const label = typeof value === 'number' ? `${value} 点` : `${riskSpecials[value]}卡`;
  return <span className={large ? 'risk-card risk-card-large' : 'risk-card'}
    data-special={typeof value !== 'number'} aria-label={label} role="img">
    <img src={illustrations[`./assets/risk-300/${value}.webp`]} alt="" />
    <strong aria-hidden="true">{typeof value === 'number' ? value : riskSpecials[value]}</strong>
  </span>;
}

function remainingSeconds(deadline: string) {
  return Math.max(0, Math.ceil((Date.parse(deadline) - Date.now()) / 1000));
}

function Clock({ deadline }: { deadline: string }) {
  const [seconds, setSeconds] = useState(() => remainingSeconds(deadline));
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(remainingSeconds(deadline)), 160);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return <div className="risk-clock" data-urgent={seconds <= 5}>
    <span>{seconds} 秒</span>
    <progress aria-label="行动剩余秒数" max={riskDecisionSeconds} value={seconds} />
  </div>;
}

function turn({ view, room }: GamePanelProps) {
  const table = view.details as unknown as RiskTable;
  const names = new Map(room.members.map((member) => [member.id, member.name]));
  const active = names.get(table.actorId) ?? '玩家';
  const ownTurn = table.actorId === room.viewerId;
  const instruction = table.winnerId ? `${names.get(table.winnerId) ?? '玩家'}获胜` : ownTurn
    ? table.pending ? `选择${riskSpecials[table.pending]}目标` : table.opening ? '轮到你抽牌' : '再抽一张，还是结算？'
    : table.pending ? `等待${active}选择目标` : `等待${active}行动`;
  return { table, names, instruction };
}

export function RiskRound(props: GamePanelProps) {
  const { table, instruction } = turn(props);
  return <section className="risk-round" aria-label="回合状态">
    <div className="risk-round-heading">
      <h2>第 {table.round} 轮{table.opening && ' · 首圈'}</h2>
      {props.decision && <Clock key={props.decision.deadline} deadline={props.decision.deadline} />}
    </div>
    <strong role="status">{instruction}</strong>
    <p>{table.event}</p>
  </section>;
}

export function RiskScores({ view, room }: GamePanelProps) {
  const table = view.details as unknown as RiskTable;
  const members = new Map(room.members.map((member) => [member.id, member]));
  return <ul className="risk-scores" aria-label="座位与累计分">
    {table.seats.map((seat) => {
      const member = members.get(seat.id);
      const current = !table.winnerId && seat.id === table.actorId;
      const flags = [
        current ? '当前行动' : null,
        member?.isBot ? 'AI' : member?.online === false && seat.id !== room.viewerId ? 'AI 接管' : null,
        member?.id === room.hostId ? '房主' : null,
        room.pauseEpoch > 0 && room.continuation && !member?.isBot
          ? room.continuation.returned.includes(seat.id) ? '已回席' : '尚未回席' : null,
        seat.status === 'banked' ? `已结算 +${seat.roundPoints}` : seat.status === 'busted' ? '撞点出局'
          : seat.frozen ? '冰冻' : null,
        seat.status === 'active' ? `可结算 ${seat.potential + seat.bonus} 分` : null,
      ].filter(Boolean);
      return <li key={seat.id} data-current={current}>
        <span className="seat-number" aria-label={`${member?.seat ?? '未知'} 号座`}>{member?.seat ?? '—'}</span>
        <div>
          <strong>{member?.name ?? '玩家'}{seat.id === room.viewerId && '（你）'}</strong>
          <p>{flags.join(' · ')}</p>
        </div>
        <span className="risk-seat-score" aria-label="累计分数"><b>{seat.score}</b> / {riskGoal}</span>
      </li>;
    })}
  </ul>;
}

function Hand({ seat, name, own = false }: { seat: RiskSeat; name: string; own?: boolean }) {
  const cardCount = seat.numbers.length + Number(seat.shield);
  return <section className="risk-hand-seat" aria-label={name}>
    <header>
      <h3>{name}</h3>
      <span>{cardCount} 张</span>
    </header>
    {cardCount > 0 ? <div className="risk-hand" role="region" tabIndex={0} aria-label={own ? '我的牌' : `${name}的手牌`}>
      {seat.numbers.map((number) => <RiskCardFace key={number} value={number} />)}
      {seat.shield && <RiskCardFace value="shield" />}
    </div> : <p className="risk-hand-empty">暂无手牌</p>}
  </section>;
}

export function RiskPanel(props: GamePanelProps) {
  const { view, room, submit, busy, decision } = props;
  const { table, names, instruction } = turn(props);
  const current = table.seats.find(({ id }) => id === room.viewerId);
  const draw = view.actions.find(({ id }) => id === 'draw');
  const settle = view.actions.find(({ id }) => id === 'settle');
  const targets = view.actions.filter(({ id }) => id.startsWith('target:'));
  const pile = <><img src={cardBack} alt="" /><strong>{draw && <>抽一张<br /></>}{table.remaining} 张</strong></>;
  return <div className="risk-table">
    <div className="risk-mobile-turn">
      <div><span>第 {table.round} 轮</span><strong role="status">{instruction}</strong></div>
      {decision && <Clock key={decision.deadline} deadline={decision.deadline} />}
    </div>
    <section className="risk-board" aria-label="行动区">
      <img className="risk-felt" src={felt} alt="" width="1280" height="720" />
      <div className="risk-piles">
        {draw ? <button type="button" aria-label="抽一张" className="risk-deck" disabled={busy} onClick={() => submit(draw.move)}>{pile}</button>
          : <div className="risk-deck risk-deck-static" role="group" aria-label="剩余牌堆">{pile}</div>}
        <div className="risk-face-up" role="group" aria-label="最近抽到的牌">
          {table.lastCard === null ? <span className="risk-empty-card">翻牌区</span> : <RiskCardFace value={table.lastCard} large />}
        </div>
      </div>
    </section>
    {(settle || targets.length > 0) && <div className="risk-actions">
      {settle && <button type="button" className="primary" disabled={busy} onClick={() => submit(settle.move)}>结算</button>}
      {targets.map((action) => <button key={action.id} className="soft-button" type="button" disabled={busy} onClick={() => submit(action.move)}>
        选择 {names.get(action.id.slice(7)) ?? '该玩家'}
      </button>)}
    </div>}
    {current && <Hand name="我的手牌" seat={current} own />}
    <section className="risk-other-hands" aria-label="其他玩家的手牌">
      {table.seats.filter(({ id }) => id !== room.viewerId).map((seat) =>
        <Hand key={seat.id} name={names.get(seat.id) ?? '玩家'} seat={seat} />)}
    </section>
  </div>;
}
