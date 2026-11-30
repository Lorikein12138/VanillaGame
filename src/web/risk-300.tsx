import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { riskDecisionSeconds, riskGame, riskGoal, riskSpecials } from '../shared/risk-300.ts';
import type { RiskCard, RiskSeat, RiskTable } from '../shared/risk-300.ts';
import type { GameNotice, MatchDecision, RoomView } from '../shared/platform.ts';
import type { GamePanelProps } from './matches.tsx';
import { useNoticeSource } from './notices.tsx';
import cardBack from './assets/risk-300/back.webp';
import './risk-300.css';

const illustrations = import.meta.glob<string>('./assets/risk-300/*.webp', { eager: true, import: 'default' });

function noticeText({ kind, value, actorId, targetId }: GameNotice, names: ReadonlyMap<string, string>) {
  if (actorId) {
    const actor = names.get(actorId) ?? '玩家';
    const target = targetId && (names.get(targetId) ?? '玩家');
    switch (kind) {
      case 'draw': return `${actor}抽到 ${value} 点。`;
      case 'protected': return `${actor}抽到重复的 ${value} 点，消耗一张保护卡。`;
      case 'busted': return `${actor}抽到重复的 ${value} 点，本轮出局。`;
      case 'shield': return `${actor}抽到保护卡。`;
      case 'shield-repeat': return `${actor}抽到重复的保护卡，已弃置。`;
      case 'special':
        return value === 'bomb' || value === 'freeze' || value === 'settle' ? `${actor}抽到${riskSpecials[value]}卡。` : undefined;
      case 'bombed': return `${actor}对${target}使用炸弹卡，清空其手牌。`;
      case 'frozen': return `${actor}对${target}使用冰冻卡。`;
      case 'forced-settlement': return `${actor}对${target}使用结算卡，${target}获得 ${value} 分。`;
      case 'settled': return `${actor}结算了 ${value} 分。`;
      case 'timed-settlement': return `${actor}行动超时，结算 ${value} 分。`;
      case 'deck-settlement': return `牌堆已空，${actor}结算 ${value} 分。`;
    }
  }
  switch (kind) {
    case 'shield': return '抽到保护卡。';
    case 'shield-repeat': return '抽到重复的保护卡，已弃置。';
    case 'special':
      return value === 'bomb' || value === 'freeze' || value === 'settle' ? `抽到${riskSpecials[value]}卡。` : undefined;
    case 'bombed': return '你被炸弹清空了手牌。';
    case 'frozen': return '你被冰冻，将跳过下次自由行动。';
  }
  if (typeof value !== 'number') return undefined;
  switch (kind) {
    case 'draw': return `抽到 ${value} 点。`;
    case 'protected': return `撞到重复的 ${value} 点，已消耗一张保护卡。`;
    case 'busted': return `撞到重复的 ${value} 点，你在本轮出局。`;
    case 'settled': return `你结算了 ${value} 分。`;
    case 'timed-settlement': return `行动超时，已为你结算 ${value} 分。`;
    case 'deck-settlement': return `牌堆已空，已为你结算 ${value} 分。`;
    case 'forced-settlement': return `你被强制结算，获得 ${value} 分。`;
  }
}

export function useRiskNotices(room: RoomView | undefined) {
  const push = useNoticeSource();
  const seenWaiting = useRef(false);
  const consumed = useRef<{ key: string; through: number }>(undefined);
  useEffect(() => {
    if (room?.game.id !== riskGame.id) return;
    if (room.status === 'waiting') seenWaiting.current = true;
    const match = room.match;
    if (!match) return;
    const history = match.view.notices ?? [];
    const key = `vanillagame:notice:${match.id}:${room.viewerId}`;
    const newest = history.at(-1)?.id ?? 0;
    if (consumed.current?.key !== key) {
      let remembered = 0;
      try { remembered = Number(sessionStorage.getItem(key)) || 0; } catch { /* Keep the in-memory cursor. */ }
      consumed.current = { key, through: Math.max(remembered, seenWaiting.current ? 0 : newest) };
    }
    const fresh = history.filter(({ id }) => id > consumed.current!.through);
    consumed.current.through = Math.max(consumed.current.through, newest);
    try { sessionStorage.setItem(key, String(consumed.current.through)); } catch { /* Keep the in-memory cursor. */ }
    const names = new Map(room.members.map(({ id, name }) => [id, name]));
    for (const event of fresh) {
      const message = noticeText(event, names);
      if (message) push('info', message);
    }
  }, [push, room]);
}

function RiskCardFace({ value, large = false }: { value: RiskCard; large?: boolean }) {
  const label = typeof value === 'number' ? `${value} 点` : `${riskSpecials[value]}卡`;
  return <span className={large ? 'risk-card risk-card-large' : 'risk-card'}
    data-special={typeof value !== 'number'} aria-label={label} role="img">
    <img src={illustrations[`./assets/risk-300/${value}.webp`]} alt="" />
    <strong aria-hidden="true">{typeof value === 'number' ? value : riskSpecials[value]}</strong>
  </span>;
}

function clockEnd(decision: MatchDecision, receivedAt: number) {
  const sample = decision.remainingMs;
  // During a rolling upgrade, an older server may only provide a wall-clock deadline.
  const duration = sample ?? (Date.parse(decision.deadline) - Date.now());
  const origin = sample === undefined ? performance.now() : receivedAt;
  const bounded = Number.isFinite(duration) ? Math.min(Math.max(0, duration), riskDecisionSeconds * 1000) : 0;
  return origin + bounded;
}

function remainingSeconds(end: number) {
  return Math.max(0, Math.ceil((end - performance.now()) / 1000));
}

function Clock({ decision, receivedAt }: { decision: MatchDecision; receivedAt: number }) {
  const [initialEnd] = useState(() => clockEnd(decision, receivedAt));
  const end = useRef(initialEnd);
  const [seconds, setSeconds] = useState(() => remainingSeconds(initialEnd));
  useEffect(() => {
    // A late sample of this same decision can only move the end closer.
    end.current = Math.min(end.current, clockEnd(decision, receivedAt));
    const tick = () => setSeconds(remainingSeconds(end.current));
    tick();
    const timer = window.setInterval(tick, 160);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [decision, receivedAt]);
  return <div className="risk-clock" data-urgent={seconds <= 5}>
    <span><b>{seconds}</b> 秒</span>
    <progress aria-label="行动剩余秒数" aria-valuetext={`${seconds} 秒`} max={riskDecisionSeconds} value={seconds} />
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
  return { table, instruction };
}

export function RiskRound(props: GamePanelProps) {
  const { table, instruction } = turn(props);
  const { decision, receivedAt } = props;
  return <section className="risk-round" aria-label="回合状态">
    <div className="risk-round-heading">
      <h2>第 {table.round} 轮{table.opening && ' · 首圈'}</h2>
      {decision && <Clock key={`${decision.actorId}:${decision.deadline}`} decision={decision} receivedAt={receivedAt} />}
    </div>
    <strong role="status" title={instruction}>{instruction}</strong>
    <p title={table.event}>{table.event}</p>
  </section>;
}

type Preview = { seatId: string; trigger: HTMLButtonElement; pinned: boolean };

function CardGlyph() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4">
    <path d="m6 4-3 1a1.5 1.5 0 0 0-1 2l3 9a1.5 1.5 0 0 0 2 1l2-1" />
    <rect x="7" y="3" width="9" height="13" rx="2" />
    <path d="M10 8h3m-3 3h3" />
  </svg>;
}

export function RiskScores({ view, room, busy, submit }: GamePanelProps) {
  const table = view.details as unknown as RiskTable;
  const members = new Map(room.members.map((member) => [member.id, member]));
  const [preview, setPreview] = useState<Preview | null>(null);
  const popup = useRef<HTMLElement>(null);
  const timer = useRef<number>(undefined);
  const suppressFocus = useRef(false);
  const shownSeat = table.seats.find((seat) => seat.id === preview?.seatId);
  const shownName = shownSeat && (members.get(shownSeat.id)?.name ?? '玩家');

  function clearPreviewTimer() {
    window.clearTimeout(timer.current);
  }

  function display(seatId: string, trigger: HTMLButtonElement) {
    clearPreviewTimer();
    setPreview((current) => current?.pinned ? current : { seatId, trigger, pinned: false });
  }

  function deferClose(seatId: string) {
    clearPreviewTimer();
    timer.current = window.setTimeout(() => {
      setPreview((current) => current?.seatId === seatId && !current.pinned ? null : current);
    }, 180);
  }

  function close(restoreFocus: boolean) {
    clearPreviewTimer();
    setPreview(null);
    if (restoreFocus) {
      suppressFocus.current = true;
      preview?.trigger.focus({ preventScroll: true });
      suppressFocus.current = false;
    }
  }

  useLayoutEffect(() => {
    const panel = popup.current;
    if (!preview || !panel) return;
    const { trigger, pinned } = preview;
    if (!panel.matches(':popover-open')) panel.showPopover();
    function position() {
      if (!panel) return;
      const { width, height } = panel.getBoundingClientRect();
      const anchor = trigger.getBoundingClientRect();
      const compact = window.matchMedia('(max-width: 767px)').matches;
      const rail = trigger.closest('.room-drawer')?.getBoundingClientRect();
      const candidate = (rail?.left ?? anchor.left) - width - 8;
      const x = compact ? (window.innerWidth - width) / 2
        : candidate >= 8 ? candidate : (rail?.right ?? anchor.right) + 8;
      const y = compact ? window.innerHeight - height - 12 : anchor.top - 16;
      panel.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + 'px';
      panel.style.top = Math.max(8, Math.min(y, window.innerHeight - height - 8)) + 'px';
    }
    position();
    const resize = new ResizeObserver(position);
    resize.observe(panel);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    if (pinned) panel.querySelector('button')?.focus({ preventScroll: true });
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setPreview(null);
      suppressFocus.current = true;
      trigger.focus({ preventScroll: true });
      suppressFocus.current = false;
    }
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || panel?.contains(event.target) ||
          event.target instanceof Element && event.target.closest('.risk-preview-trigger')) return;
      setPreview(null);
    }
    window.addEventListener('keydown', escape);
    window.addEventListener('pointerdown', outside);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('keydown', escape);
      window.removeEventListener('pointerdown', outside);
    };
  }, [preview]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return <><ul className="risk-scores" aria-label="座位与累计分">
    {table.seats.map((seat) => {
      const member = members.get(seat.id);
      const own = seat.id === room.viewerId;
      const name = member?.name ?? '玩家';
      const current = !table.winnerId && seat.id === table.actorId;
      const target = view.actions.find(({ id }) => id === `target:${seat.id}`);
      const cardCount = seat.numbers.length + Number(seat.shield);
      const flags = [
        current ? { label: '当前行动', tone: 'action' } : null,
        seat.status === 'banked' ? { label: `已结算 +${seat.roundPoints}`, tone: 'settled' }
          : seat.status === 'busted' ? { label: '撞点出局', tone: 'bust' }
          : seat.frozen ? { label: '冰冻', tone: 'frozen' } : null,
        !member?.isBot && member?.online === false && !own ? { label: 'AI 接管', tone: 'frozen' } : null,
        member?.id === room.hostId ? { label: '房主', tone: 'neutral' } : null,
      ];
      return <li key={seat.id} data-current={current} data-target={!!target}
        onPointerEnter={(event) => { if (event.pointerType === 'mouse' && preview?.seatId === seat.id) clearPreviewTimer(); }}
        onPointerLeave={(event) => { if (event.pointerType === 'mouse' && preview?.seatId === seat.id) deferClose(seat.id); }}>
        <span className="seat-number" aria-label={`${member?.seat ?? '未知'} 号座`}>{member?.seat ?? '—'}</span>
        <div className="risk-player">
          <div className="risk-player-heading">
            <strong title={name}>{name}{own && '（你）'}</strong>
            <span className="risk-seat-score" aria-label="累计分数"><b>{seat.score}</b><span> / {riskGoal}</span></span>
          </div>
          <div className="risk-player-tags">
            {flags.map((flag) => flag && <span key={flag.label} className="risk-player-tag" data-tone={flag.tone}>{flag.label}</span>)}
          </div>
        </div>
        {target && <button type="button" className="risk-target" aria-label={`选择 ${name}`} disabled={busy} onClick={() => {
          close(false);
          submit(target.move);
        }}>选择</button>}
        {!own && <button type="button" className="risk-preview-trigger"
          aria-label={`查看${name}的手牌（${cardCount} 张）`} aria-expanded={preview?.seatId === seat.id}
          onPointerEnter={(event) => { if (event.pointerType === 'mouse') display(seat.id, event.currentTarget); }}
          onFocus={(event) => { if (!suppressFocus.current) display(seat.id, event.currentTarget); }}
          onBlur={() => deferClose(seat.id)}
          onClick={(event) => {
            if (preview?.seatId === seat.id && preview.pinned) close(true);
            else setPreview({ seatId: seat.id, trigger: event.currentTarget, pinned: true });
          }}><CardGlyph /><span>{cardCount}</span></button>}
      </li>;
    })}
  </ul>
    {shownSeat && <section ref={popup} className="risk-preview" popover="manual" aria-label={`${shownName}的公开手牌`}
      onPointerEnter={clearPreviewTimer} onPointerLeave={() => deferClose(shownSeat.id)}>
      <button type="button" className="risk-preview-close" aria-label="关闭手牌预览" onClick={() => close(true)}>×</button>
      <Hand name={`${shownName}的手牌`} seat={shownSeat} />
    </section>}
  </>;
}

function Hand({ seat, name, own = false }: { seat: RiskSeat; name: string; own?: boolean }) {
  const cardCount = seat.numbers.length + Number(seat.shield);
  return <section className="risk-hand-seat" aria-label={name}>
    <header>
      <h3>{name}</h3>
      <span>{cardCount} 张{seat.status === 'active' && ` · 可结算 ${seat.potential + seat.bonus} 分`}</span>
    </header>
    {cardCount > 0 ? <div className="risk-hand" role="region" aria-label={own ? '我的牌' : '牌面'}>
      {seat.numbers.map((number) => <RiskCardFace key={number} value={number} />)}
      {seat.shield && <RiskCardFace value="shield" />}
    </div> : <p className="risk-hand-empty">暂无手牌</p>}
  </section>;
}

export function RiskPanel(props: GamePanelProps) {
  const { view, room, submit, busy } = props;
  const { table } = turn(props);
  const current = table.seats.find(({ id }) => id === room.viewerId);
  const draw = view.actions.find(({ id }) => id === 'draw');
  const settle = view.actions.find(({ id }) => id === 'settle');
  const lastDrawer = room.members.find(({ id }) => id === table.lastDrawActorId)?.name;
  const pile = <><img src={cardBack} alt="" /><strong>{draw && <>抽一张<br /></>}{table.remaining} 张</strong></>;
  return <div className="risk-table">
    <div className="risk-felt" aria-hidden="true" />
    <section className="risk-board" aria-label="行动区">
      <div className="risk-piles">
        {draw ? <button type="button" aria-label="抽一张" className="risk-deck" disabled={busy} onClick={() => submit(draw.move)}>{pile}</button>
          : <div className="risk-deck risk-deck-static" role="group" aria-label="剩余牌堆">{pile}</div>}
        <div className="risk-face-up" role="group" aria-label="最近抽到的牌">
          {table.lastCard === null ? <span className="risk-empty-card">翻牌区</span> : <RiskCardFace value={table.lastCard} large />}
          {table.lastCard !== null && lastDrawer && <span className="risk-last-drawer" title={lastDrawer}>{lastDrawer}</span>}
        </div>
        {settle && <button type="button" className="primary risk-settle" disabled={busy} onClick={() => submit(settle.move)}>结算</button>}
      </div>
    </section>
    {current && <Hand name="我的手牌" seat={current} own />}
  </div>;
}
