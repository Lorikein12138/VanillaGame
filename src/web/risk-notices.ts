import { useLayoutEffect, useRef, useState } from 'react';
import type { GameNotice, RoomView } from '../shared/platform.ts';
import { riskGame, riskSpecials } from '../shared/risk-300.ts';
import { useNoticeSource } from './notices.tsx';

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

export interface RiskMotionBatch {
  matchId: string;
  observedAt: number;
  events: readonly GameNotice[];
}

export function useRiskNotices(room: RoomView | undefined) {
  const [motion, setMotion] = useState<RiskMotionBatch>();
  const push = useNoticeSource('table', Boolean(room));
  const seenWaiting = useRef(false);
  const consumed = useRef<{ key: string; through: number }>(undefined);
  useLayoutEffect(() => {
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
    if (fresh.length && match.status === 'active') {
      setMotion({ matchId: match.id, observedAt: performance.now(), events: fresh.slice(-2) });
    }
  }, [push, room]);
  return room?.match?.id === motion?.matchId ? motion : undefined;
}
