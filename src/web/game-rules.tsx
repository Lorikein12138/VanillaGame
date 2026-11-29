import { riskDecisionSeconds, riskGame, riskGoal } from '../shared/risk-300.ts';

export function GameRules({ gameId }: { gameId: string }) {
  if (gameId !== riskGame.id) return <p>这个游戏暂未提供规则说明。</p>;

  return <dl className="game-rules">
    <div><dt>抽牌与结算</dt><dd>首圈每人抽一张，之后可以抽牌或主动结算。撞到手中已有的点数时，失去本轮手牌和得分。主动结算时，最长一段连号达到三张就按张数加分。</dd></div>
    <div><dt>特殊牌</dt><dd>炸弹清空目标手牌，冰冻跳过目标下一次自由行动，结算卡让目标立即结算。保护卡抵消一次撞点，留到结算时加一次手中最高点数。</dd></div>
    <div><dt>时间与胜负</dt><dd>抽牌或结算、特殊牌选人各有 {riskDecisionSeconds} 秒。牌堆抽空时先处理最后一张，再从抽牌者起顺时针结算。先累计到 {riskGoal} 分者获胜。</dd></div>
  </dl>;
}
