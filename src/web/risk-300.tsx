import { useEffect, useState } from 'react';
import { riskDecisionSeconds, riskGoal, riskSpecials } from '../shared/risk-300.ts';
import type { RiskCard, RiskTable } from '../shared/risk-300.ts';
import type { GamePanelProps } from './matches.tsx';
import cardBack from './assets/risk-300/back.webp';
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

export function RiskPanel({ view, members, decision, viewerId, submit, busy }: GamePanelProps) {
  const table = view.details as unknown as RiskTable;
  const actors = new Map(members.map((member) => [member.id, member]));
  const active = actors.get(table.actorId);
  const winner = table.winnerId && actors.get(table.winnerId);
  const current = table.seats.find(({ id }) => id === viewerId);
  const draw = view.actions.find(({ id }) => id === 'draw');
  const settle = view.actions.find(({ id }) => id === 'settle');
  const targets = new Map(view.actions.filter(({ id }) => id.startsWith('target:')).map((action) => [action.id.slice(7), action]));
  const isOwnTurn = table.actorId === viewerId;
  const instruction = winner ? `${winner.name}获胜` : isOwnTurn
    ? table.pending ? `选择${riskSpecials[table.pending]}目标` : table.opening ? '轮到你抽牌' : '再抽一张，还是结算？'
    : table.pending ? `等待${active?.name ?? '玩家'}选择目标` : `等待${active?.name ?? '玩家'}行动`;
  const pile = <><img src={cardBack} alt="" /><strong>{draw && <>抽一张<br /></>}{table.remaining} 张</strong></>;
  return <div className="risk-table">
    <header className="risk-heading">
      <div><h3>险点300</h3><span>第 {table.round} 轮{table.opening && ' · 首圈'}</span></div>
      {decision && <Clock key={decision.deadline} deadline={decision.deadline} />}
    </header>
    <section className="risk-board" aria-label="行动区">
      <div className="risk-piles">
        {draw ? <button type="button" aria-label="抽一张" className="risk-deck" disabled={busy} onClick={() => submit(draw.move)}>{pile}</button>
          : <div className="risk-deck risk-deck-static" aria-label="剩余牌堆">{pile}</div>}
        <div className="risk-face-up" aria-label="最近抽到的牌">
          {table.lastCard === null ? <span className="risk-empty-card">翻牌区</span> : <RiskCardFace value={table.lastCard} large />}
        </div>
      </div>
      <div className="risk-turn">
        <strong role="status">{instruction}</strong>
        <p>{table.event}</p>
        {isOwnTurn && !winner && current && !table.pending && <p>当前可结算 {current.potential + current.bonus} 分
          {!!current.bonus && <>（含连号 +{current.bonus}）</>}</p>}
        {settle && <button type="button" className="primary" disabled={busy} onClick={() => submit(settle.move)}>结算</button>}
      </div>
    </section>
    <ul className="risk-seats" aria-label="各座位公开手牌">
      {table.seats.map((seat) => {
        const member = actors.get(seat.id);
        const target = targets.get(seat.id);
        const flag = seat.status === 'banked' ? `已结算 +${seat.roundPoints}` : seat.status === 'busted' ? '撞点出局'
          : seat.frozen ? '冰冻' : member?.isBot ? 'AI' : member?.online === false && seat.id !== viewerId ? 'AI 接管' : null;
        return <li key={seat.id} data-current={!winner && seat.id === table.actorId} data-target={!!target}>
          <header>
            <span className="risk-seat-label">{member?.name ?? '玩家'}{seat.id === viewerId && '（你）'}</span>
            <span className="risk-seat-score" aria-label="累计分数"><b>{seat.score}</b> / {riskGoal}</span>
          </header>
          <div className="risk-seat-state">
            {flag && <span className="risk-tag">{flag}</span>}
            {seat.status === 'active' && <span>{seat.potential} 分{seat.bonus > 0 && ` · 连号 +${seat.bonus}`}</span>}
          </div>
          <div className="risk-hand" aria-label="公开手牌">
            {seat.numbers.map((number) => <RiskCardFace key={number} value={number} />)}
            {seat.shield && <RiskCardFace value="shield" />}
            {!seat.numbers.length && !seat.shield && <span className="risk-hand-empty">手牌为空</span>}
          </div>
          {target && <button className="soft-button" type="button" disabled={busy} onClick={() => submit(target.move)}>
            选择 {member?.name ?? '该玩家'}
          </button>}
        </li>;
      })}
    </ul>
    <details className="risk-rules">
      <summary>玩法规则</summary>
      <p>首圈每人抽一张，之后抽牌或主动结算。撞到手中已有的点数时，失去本轮手牌和得分。保护卡抵消一次撞点，留到结算时加一次最高点数。</p>
      <p>炸弹清空目标手牌，冰冻跳过下一次自由行动，结算卡立即结算目标。主动结算时取最长连号，至少三个点数才加同样的分数。</p>
      <p>牌堆抽空时先处理最后一张牌，再从抽牌者起顺时针结算。第一个累计达到 300 分的人立即获胜。</p>
    </details>
  </div>;
}
