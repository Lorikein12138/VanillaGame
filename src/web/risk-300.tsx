import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { riskDecisionSeconds, riskGoal, riskSpecials } from '../shared/risk-300.ts';
import type { RiskCard, RiskSeat, RiskTable } from '../shared/risk-300.ts';
import type { MatchDecision } from '../shared/platform.ts';
import type { GamePanelProps } from './matches.tsx';
import { TableNotices } from './notices.tsx';
import { RiskMotion } from './risk-motion.tsx';
import type { RiskMotionBatch } from './risk-notices.ts';
import bomb from './assets/tabletop/bomb.webp';
import cardBack from './assets/tabletop/card-back.webp';
import freeze from './assets/tabletop/freeze.webp';
import settleCard from './assets/tabletop/settle.webp';
import shield from './assets/tabletop/shield.webp';
import './risk-300.css';

const specialIllustrations = { bomb, freeze, settle: settleCard, shield };

function RiskCardFace({ value, large = false }: { value: RiskCard; large?: boolean }) {
  const numeric = typeof value === 'number';
  const label = numeric ? `${value} 点` : `${riskSpecials[value]}卡`;
  return <span className={large ? 'risk-card risk-card-large' : 'risk-card'}
    data-special={!numeric} data-risk-card={value} aria-label={label} role="img">
    {numeric ? <>
      <span className="risk-card-corner" aria-hidden="true">{value}</span>
      <strong aria-hidden="true">{value}</strong>
      <span className="risk-card-corner" aria-hidden="true">{value}</span>
    </> : <>
      <span className="risk-card-art"><img src={specialIllustrations[value]} alt="" width={192} height={192} /></span>
      <strong aria-hidden="true">{riskSpecials[value]}</strong>
    </>}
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
    <span>{seconds <= 5 && '即将超时 · '}<b>{seconds}</b> 秒</span>
    <progress aria-label="行动剩余秒数" aria-valuetext={`${seconds} 秒`} max={riskDecisionSeconds} value={seconds} />
  </div>;
}

function riskMembers(room: GamePanelProps['room']) {
  const match = room.match;
  return match && match.status !== 'active' && match.ending
    ? match.ending.participants.map((participant) => ({ ...participant, online: undefined, aiControlled: undefined })) : room.members;
}

function turn({ view, room, active }: GamePanelProps) {
  const table = view.details as unknown as RiskTable;
  const members = new Map(riskMembers(room).map((member) => [member.id, member]));
  const current = members.get(table.actorId);
  const currentName = current?.seat ? `${current.seat} 号位 · ${current.name ?? '玩家'}` : current?.name ?? '玩家';
  const ownTurn = table.actorId === room.viewerId;
  const targetInstruction = active && ownTurn && table.pending && view.actions.some(({ id }) => id.startsWith('target:'))
    ? `选择${riskSpecials[table.pending]}目标` : undefined;
  const instruction = table.winnerId ? `${members.get(table.winnerId)?.name ?? '玩家'}获胜` : !active ? view.summary : ownTurn
    ? `轮到你 · ${table.pending ? `选择${riskSpecials[table.pending]}目标` : table.opening ? '抽一张牌' : '抽牌或结算'}`
    : `等待 ${currentName}${table.pending ? '选择目标' : '行动'}`;
  return { table, instruction, targetInstruction };
}

export function RiskRound(props: GamePanelProps) {
  const { table, instruction, targetInstruction } = turn(props);
  const { decision, receivedAt } = props;
  return <section className="risk-round" aria-label="回合状态">
    <div className="risk-round-heading">
      <h2>第 {table.round} 轮{table.opening && ' · 首圈'}</h2>
      {decision && <Clock key={`${decision.actorId}:${decision.deadline}`} decision={decision} receivedAt={receivedAt} />}
    </div>
    {!targetInstruction && <strong role="status" title={instruction}>{instruction}</strong>}
    {table.event && <p title={table.event}>{table.event}</p>}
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

function RiskScores({ view, room, active, submit, busy, targetInstruction }: GamePanelProps & { targetInstruction?: string }) {
  const table = view.details as unknown as RiskTable;
  const members = new Map(riskMembers(room).map((member) => [member.id, member]));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [scrollable, setScrollable] = useState(false);
  const scores = useRef<HTMLUListElement>(null);
  const scrollHint = useId();
  const popup = useRef<HTMLElement>(null);
  const timer = useRef<number>(undefined);
  const suppressFocus = useRef(false);
  const shownSeat = active ? table.seats.find((seat) => seat.id === preview?.seatId) : undefined;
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
    if (!active || !preview || !panel) return;
    const { trigger, pinned } = preview;
    if (!panel.matches(':popover-open')) panel.showPopover();
    function position() {
      if (!panel) return;
      const { width, height } = panel.getBoundingClientRect();
      const anchor = trigger.getBoundingClientRect();
      const compact = window.matchMedia('(max-width: 767px)').matches;
      const across = anchor.left + anchor.width / 2 >= window.innerWidth / 2;
      const x = compact ? (window.innerWidth - width) / 2 : across ? anchor.left - width - 8 : anchor.right + 8;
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
      if (event.key !== 'Escape' || event.defaultPrevented
        || document.querySelector('dialog:modal, .risk-room-details:popover-open')) return;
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
  }, [active, preview]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const list = scores.current;
    const seating = list?.parentElement;
    if (!list || !seating) return;
    // Compare with the whole seat area so showing the hint cannot itself keep it visible.
    const update = () => setScrollable(list.scrollHeight > seating.clientHeight + 1);
    const resize = new ResizeObserver(update);
    resize.observe(seating);
    list.querySelectorAll('li').forEach((seat) => resize.observe(seat));
    update();
    return () => resize.disconnect();
  }, [table.seats.length, targetInstruction]);

  const seatsPerRail = Math.ceil(table.seats.length / 2);
  return <div className="risk-seating" role={targetInstruction ? 'group' : undefined} aria-label={targetInstruction}>
    <p id={scrollHint} className="risk-scroll-hint" hidden={!scrollable}>↕ 滚动查看座位</p>
    <ul ref={scores} className="risk-scores" aria-label="座位与累计分" aria-describedby={scrollable ? scrollHint : undefined} role="list" tabIndex={0}>
    {table.seats.map((seat, index) => {
      const member = members.get(seat.id);
      const own = seat.id === room.viewerId;
      const name = member?.name ?? '玩家';
      const current = active && seat.id === table.actorId;
      const seatNumber = member?.seat ?? index + 1;
      const farRail = index >= seatsPerRail;
      const cardCount = seat.numbers.length + Number(seat.shield);
      const target = view.actions.find(({ id }) => id === `target:${seat.id}`);
      const flags = [
        current ? { label: '当前行动', tone: 'action' } : null,
        own ? { label: '你', tone: 'neutral' } : null,
        seat.status === 'banked' ? { label: `已结算 +${seat.roundPoints}`, tone: 'settled' }
          : seat.status === 'busted' ? { label: '撞点出局', tone: 'bust' }
          : seat.frozen ? { label: '冰冻', tone: 'frozen' } : null,
        member?.isBot && !/^AI(?:\s|$)/.test(name) ? { label: 'AI', tone: 'neutral' } : null,
        !member?.isBot && !own && member?.online === false
          ? { label: member.aiControlled ? '离线 · AI 接管' : '离线', tone: 'frozen' } : null,
        member?.id === room.hostId ? { label: '房主', tone: 'neutral' } : null,
      ];
      return <li key={seat.id} data-risk-seat={seat.id} data-current={current} data-rail={farRail ? 'end' : 'start'}
        style={{ '--risk-row': index % seatsPerRail + 1 } as CSSProperties}
        onPointerEnter={(event) => { if (event.pointerType === 'mouse' && preview?.seatId === seat.id) clearPreviewTimer(); }}
        onPointerLeave={(event) => { if (event.pointerType === 'mouse' && preview?.seatId === seat.id) deferClose(seat.id); }}>
        <span className="seat-number" aria-label={`${member?.seat ?? '未知'} 号座`}>{member?.seat ?? '—'}</span>
        <div className="risk-player-heading">
          <strong title={name}>{name}</strong>
          <span className="risk-seat-score" aria-label="累计分数"><b>{seat.score}</b><span> / {riskGoal}</span></span>
        </div>
        {active && <button type="button" className="risk-preview-trigger"
          aria-label={`查看${name}的公开手牌（${cardCount} 张）`} aria-expanded={preview?.seatId === seat.id}
          onPointerEnter={(event) => { if (event.pointerType === 'mouse') display(seat.id, event.currentTarget); }}
          onFocus={(event) => { if (!suppressFocus.current && matchMedia('(hover: hover)').matches) display(seat.id, event.currentTarget); }}
          onBlur={() => deferClose(seat.id)}
          onClick={(event) => {
            if (preview?.seatId === seat.id && preview.pinned) close(true);
            else setPreview({ seatId: seat.id, trigger: event.currentTarget, pinned: true });
          }}><CardGlyph /><span>{cardCount}</span></button>}
        {flags.some(Boolean) && <div className="risk-player-tags">
          {flags.map((flag) => flag && <span key={flag.label} className="risk-player-tag" data-tone={flag.tone}>{flag.label}</span>)}
        </div>}
        {target && <button type="button" className="soft-button risk-target" disabled={busy}
          aria-label={`选择 ${name}（${seatNumber} 号位）`} onClick={() => submit(target.move)}>选择</button>}
      </li>;
    })}
  </ul>
    {shownSeat && <section ref={popup} className="risk-preview" popover="manual" aria-label={`${shownName}的公开手牌`}
      onPointerEnter={clearPreviewTimer} onPointerLeave={() => deferClose(shownSeat.id)}>
      <button type="button" className="risk-preview-close" aria-label="关闭手牌预览" onClick={() => close(true)}>×</button>
      <Hand name={`${shownName}的手牌`} seat={shownSeat} />
    </section>}
  </div>;
}

function Hand({ seat, name, own = false }: { seat: RiskSeat; name: string; own?: boolean }) {
  const cardCount = seat.numbers.length + Number(seat.shield);
  return <section className="risk-hand-seat" aria-label={name} data-own={own || undefined}>
    <header>
      <h3>{name}</h3>
      <span>{own && `累计 ${seat.score} 分 · `}{cardCount} 张{seat.status === 'active' && ` · 可结算 ${seat.potential + seat.bonus} 分`}</span>
    </header>
    {cardCount > 0 ? <div className="risk-hand" role="region" aria-label={own ? '我的牌' : '牌面'} tabIndex={own ? 0 : undefined}>
      {seat.numbers.map((number) => <RiskCardFace key={number} value={number} />)}
      {seat.shield && <RiskCardFace value="shield" />}
    </div> : <p className="risk-hand-empty">暂无手牌</p>}
  </section>;
}

export function RiskPresentation({ motion, commandStatus, ...props }: GamePanelProps & {
  motion?: RiskMotionBatch;
  commandStatus?: ReactNode;
}) {
  const board = useRef<HTMLDivElement>(null);
  const { view, room, submit, busy } = props;
  const { table, targetInstruction } = turn(props);
  const current = table.seats.find(({ id }) => id === room.viewerId);
  const draw = view.actions.find(({ id }) => id === 'draw');
  const settle = view.actions.find(({ id }) => id === 'settle');
  const members = riskMembers(room);
  const lastDrawer = members.find(({ id }) => id === table.lastDrawActorId);
  return <div className="risk-table" ref={board}>
    <RiskMotion batch={motion} board={board} table={table} viewerId={room.viewerId} back={cardBack}
      face={(value) => <RiskCardFace large value={value} />} />
    <div className="risk-field">
      <RiskRound {...props} />
      <section className="risk-board" aria-label="牌堆">
        <div className="risk-piles">
          <div className="risk-pile" role="group" aria-label="剩余牌堆">
            <div className="risk-deck"><img src={cardBack} alt="" /></div>
            <span>牌堆 {table.remaining} 张</span>
          </div>
          <div className="risk-pile" role="group" aria-label="最近抽到的牌">
            <div className="risk-face-up">
              {table.lastCard === null ? <span className="risk-empty-card">待翻牌</span> : <RiskCardFace value={table.lastCard} large />}
            </div>
            {lastDrawer?.name ? <span>翻牌者 <span className="risk-last-drawer">{lastDrawer.name}</span></span> : <span>最近翻牌</span>}
          </div>
        </div>
      </section>
      <RiskScores {...props} targetInstruction={targetInstruction} />
      <TableNotices compact />
    </div>
    {current && <Hand name="我的手牌" seat={current} own />}
    <section className="risk-action-slot" aria-label="行动区">
      {targetInstruction ? <p className="risk-target-instruction" role="status" aria-hidden={Boolean(commandStatus) || undefined}>轮到你 · {targetInstruction}</p>
        : (draw || settle) && <div className="risk-actions" aria-label="本轮动作" role="group">
          {draw && <button type="button" className="primary" disabled={busy} onClick={() => submit(draw.move)}>抽一张</button>}
          {settle && <button type="button" className="soft-button risk-settle" disabled={busy} onClick={() => submit(settle.move)}>结算</button>}
        </div>}
      <div className="risk-action-status">{commandStatus}</div>
    </section>
  </div>;
}
