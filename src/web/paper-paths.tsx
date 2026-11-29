import { paperCardLabel, paperLanes } from '../shared/paper-paths.ts';
import type { PaperCard, PaperLane, PaperTable } from '../shared/paper-paths.ts';
import back from './assets/paper-paths-back.jpg';
import { CardActions, CardPlay } from './card-play.tsx';
import type { GamePanelProps } from './matches.tsx';

const lanes: readonly PaperLane[] = ['left', 'right'];

function PaperFace({ card }: { card: PaperCard }) {
  return <span className="paper-face" data-color={card.color} role="img" aria-label={paperCardLabel(card)}>
    <strong>{card.value === 'block' ? '封' : card.value}</strong>
  </span>;
}

export function PaperPathsPanel({ view, revision, submit, busy, members }: GamePanelProps) {
  const table = view.details as PaperTable;
  const hand = view.cardPlay?.hand ?? [];
  const faces = new Map(table.hand.map((card) => [card.id, card]));
  const targets = lanes.map((id) => ({
    id, label: paperLanes[id], blocked: table.blocked === id,
    content: <div className="paper-lane">
      <strong>{paperLanes[id]}</strong>
      <PaperFace card={table.lanes[id]} />
      {table.blocked === id && <span className="paper-lock">本回合封锁</span>}
    </div>,
  }));
  const current = members.find(({ seat }) => seat === table.currentSeat);
  const summary = view.summary !== '轮到你' && view.summary !== '对局结束' && current ? `轮到 ${current.name}` : view.summary;

  return <div className="paper-table">
    <div className="paper-round">
      <div className="paper-stock">
        <img src={back} width="36" height="54" alt="" />
        <div><strong>摸牌堆</strong><p>可摸 {table.drawCount} 张</p></div>
      </div>
      <p role="status">{summary}</p>
    </div>
    <ul className="paper-seats" aria-label="各席余牌">
      {table.counts.map(({ seat, remaining }) => <li key={seat}>
        <img src={back} width="15" height="22" alt="" />
        <span>{members.find((member) => member.seat === seat)?.name ?? `${seat} 号座`}</span>
        <strong>{remaining} 张</strong>
      </li>)}
    </ul>
    <CardPlay hand={hand} actions={view.actions} revision={revision} busy={busy} targets={targets} submit={submit}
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
        <li>打出封路牌后，下一位玩家本回合不能用这条路。封锁消失后，封路牌仍在路顶，只能用同色牌覆盖。</li>
        <li>没有可出的牌时，摸一张就结束回合。摸牌堆用尽后会洗回此前覆盖的牌。仍无牌可摸时跳过。</li>
        <li>最先出完手牌的人获胜。如果全桌都无法出牌或摸牌，手牌最少者获胜，并列最少者打平。</li>
      </ul>
    </details>
  </div>;
}
