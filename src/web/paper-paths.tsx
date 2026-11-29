import { paperCardLabel, paperColors, paperLanes } from '../shared/paper-paths.ts';
import type { PaperCard, PaperLane, PaperTable } from '../shared/paper-paths.ts';
import back from './assets/paper-back.webp';
import clay from './assets/paper-clay.webp';
import moss from './assets/paper-moss.webp';
import indigo from './assets/paper-indigo.webp';
import wheat from './assets/paper-wheat.webp';
import block from './assets/paper-block.webp';
import switchTrack from './assets/paper-switch.webp';
import link from './assets/paper-link.webp';
import { CardActions, CardPlay } from './card-play.tsx';
import type { GamePanelProps } from './matches.tsx';

const lanes: readonly PaperLane[] = ['left', 'right'];
const colorImages = { clay, moss, indigo, wheat };
const specialImages = { block, reroute: switchTrack, link };
const specialMarks = { block: '封', reroute: '改', link: '连' };

function PaperFace({ card }: { card: PaperCard }) {
  const mark = typeof card.value === 'number' ? card.value : specialMarks[card.value];
  const art = typeof card.value === 'number' ? colorImages[card.color] : specialImages[card.value];
  return <span className="paper-face" data-color={card.color} role="img" aria-label={paperCardLabel(card)}>
    <img src={art} alt="" draggable={false} />
    <strong className="paper-mark" data-mark={mark}><span>{mark}</span></strong>
    <span className="paper-color" aria-hidden="true">{paperColors[card.color]}</span>
  </span>;
}

export function PaperPathsPanel({ view, revision, submit, busy, members }: GamePanelProps) {
  const table = view.details as PaperTable;
  const hand = view.cardPlay?.hand ?? [];
  const faces = new Map(table.hand.map((card) => [card.id, card]));
  const bonusLane = table.bonusLane ?? null;
  const targets = lanes.map((id) => ({
    id, label: paperLanes[id], blocked: table.blocked === id,
    content: <div className="paper-lane">
      <strong>{paperLanes[id]}</strong>
      <PaperFace card={table.lanes[id]} />
      {table.blocked === id ? <span className="paper-lock">本回合封锁</span>
        : bonusLane === id && <span className="paper-bonus">连行目标</span>}
    </div>,
  }));
  const current = members.find(({ seat }) => seat === table.currentSeat);
  const summary = view.summary !== '轮到你' && view.summary !== '对局结束' && current ? `轮到 ${current.name}` : view.summary;

  return <div className="paper-table">
    <ul className="paper-seats" aria-label="各席余牌">
      {table.counts.map(({ seat, remaining }) => <li key={seat} data-current={summary !== '对局结束' && table.currentSeat === seat}>
        <span className="seat-number" aria-label={`${seat} 号座`}>{seat}</span>
        <span className="paper-seat-copy"><span>{members.find((member) => member.seat === seat)?.name ?? `${seat} 号座`}</span>
          <strong>{remaining} 张</strong></span>
      </li>)}
    </ul>
    <div className="paper-round">
      <p role="status">{summary}{bonusLane && <span className="paper-bonus-message">连行 · 仅可打到{paperLanes[bonusLane]}</span>}</p>
    </div>
    <CardPlay hand={hand} actions={view.actions} revision={revision} busy={busy} targets={targets} submit={submit}
      targetAccessory={<div className="paper-stock">
        <img src={back} width="124" height="186" alt="" draggable={false} />
        <div><strong>摸牌堆</strong><p>可摸 {table.drawCount} 张</p></div>
      </div>}
      renderCard={(card) => {
        const face = faces.get(card.id);
        return face ? <PaperFace card={face} /> : card.label;
      }} />
    {hand.some(({ targetActions }) => targetActions?.length) && <p className="field-help">把牌拖到可用路线，或点按手牌出牌。</p>}
    <CardActions hand={hand} actions={view.actions} busy={busy} submit={submit} />
    <details className="paper-rules">
      <summary>玩法规则</summary>
      <ul>
        <li>每人起手 5 张。轮到你时选一张牌打到一条路。数字牌可跟同色或同数字，封路牌只能跟同色。</li>
        <li>点按或用键盘选牌，有两条路可用时再选路线。屏幕较窄时可横滑查看更多手牌。</li>
        <li>打出封路牌后，下一位玩家本回合不能用这条路。封锁消失后，可用同色牌或任意改道牌覆盖路顶的封路牌。</li>
        <li>没有可出的牌时，摸一张就结束回合。摸牌堆用尽后会洗回此前覆盖的牌。仍无牌可摸时跳过。</li>
        <li>最先出完手牌的人获胜。如果全桌都无法出牌或摸牌，手牌最少者获胜，并列最少者打平。</li>
        <li>改道可打到任意未封锁的路，以牌面颜色作为该路新的接牌颜色。</li>
        <li>连行牌只能跟同色。连行盖牌后，可在另一条未封锁的路再出一张合法牌，或选择「结束连行」。同一回合最多连行一次。</li>
      </ul>
    </details>
  </div>;
}
