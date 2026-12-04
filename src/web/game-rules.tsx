import { useId, useRef } from 'react';
import type { GameSummary } from '../shared/platform.ts';
import { riskDecisionSeconds, riskGame, riskGoal } from '../shared/risk-300.ts';

function GameRules({ game }: { game: GameSummary }) {
  if (game.id !== riskGame.id) return <p>这个游戏暂未提供规则说明。</p>;

  return <dl className="game-rules">
    <div><dt>牌组与回合</dt><dd>{game.minPlayers}–{game.maxPlayers} 人。牌组共 94 张，点数 1 至 12 的数字牌各有与点数相同的张数，炸弹、冰冻、结算和保护牌各有 4 张。手牌公开。第一轮随机指定起手玩家，之后每轮重新洗牌，起手顺时针轮换。</dd></div>
    <div><dt>抽牌与结算</dt><dd>首圈每人抽一张，之后可以抽牌或主动结算。抽到手中已有的点数时，若没有保护，失去本轮手牌并记零分。主动结算时加总数字，最长一段连号至少三张时加该段张数。被强制结算时按基本分计分。结算或撞点出局的玩家本轮停止行动。</dd></div>
    <div><dt>炸弹</dt><dd>选择持有数字牌或保护牌的其他在场玩家，清空其数字牌和保护牌。</dd></div>
    <div><dt>冰冻</dt><dd>选择未被冰冻的其他在场玩家，跳过其下一次自由行动，首圈抽牌照常。</dd></div>
    <div><dt>结算</dt><dd>选择持有数字牌的其他在场玩家，立即为其结算基本分。</dd></div>
    <div><dt>保护</dt><dd>每人最多持有一张。撞点时消耗保护牌抵消本次撞点，重复的数字牌弃置。留到结算时，再加一次手中最高点数。炸弹、冰冻或结算牌没有合法目标时立即弃置。</dd></div>
    <div><dt>时限</dt><dd>每次行动和每次选择特殊牌目标各有 {riskDecisionSeconds} 秒。首圈超时自动抽牌，自由行动超时按基本分结算，选择目标超时弃置特殊牌。断线时由 AI 暂代，重新连接可继续操作原座。</dd></div>
    <div><dt>胜负</dt><dd>先累计到 {riskGoal} 分的玩家立即获胜。牌堆抽空时先处理最后一张，再从抽牌者起顺时针为尚未出局或结算的玩家结算。</dd></div>
  </dl>;
}

export function RulesDialog({ game, disabled = false, buttonClassName = 'soft-button' }: {
  game: GameSummary; disabled?: boolean; buttonClassName?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  return <>
    <button className={buttonClassName} type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>查看规则</button>
    <dialog className="rules-dialog" ref={dialog} aria-labelledby={title}>
      <header>
        <h2 id={title}>{game.name}规则</h2>
        <button className="soft-button" type="button" onClick={() => dialog.current?.close()}>关闭</button>
      </header>
      <div className="rules-content" tabIndex={0}><GameRules game={game} /></div>
    </dialog>
  </>;
}
