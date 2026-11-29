export const paperPaths = {
  id: 'paper-paths', version: '1', default: true, name: '纸路双线', minPlayers: 2, maxPlayers: 6,
} as const;

export const paperColors = {
  clay: '陶红', moss: '苔绿', indigo: '靛蓝', wheat: '麦黄',
} as const;

export const paperLanes = { left: '左路', right: '右路' } as const;

export type PaperColor = keyof typeof paperColors;
export type PaperLane = keyof typeof paperLanes;
export type PaperCard = { id: string; color: PaperColor; value: number | 'block' };
export type PaperTable = {
  lanes: Record<PaperLane, PaperCard>;
  blocked: PaperLane | null;
  currentSeat: number;
  counts: { seat: number; remaining: number }[];
  drawCount: number;
  hand: PaperCard[];
};

export function paperCardLabel({ color, value }: PaperCard) {
  return `${paperColors[color]} ${value === 'block' ? '封路' : value}`;
}
