import { z } from 'zod';
import type { GameOptionDefinition } from '../../src/shared/platform.ts';
import { defineGame } from '../../src/server/game-module.ts';

const stateSchema = z.strictObject({
  hints: z.boolean(),
  style: z.string(),
  rounds: z.number(),
  restores: z.number(),
});

export const optionGameId = 'game-options-fixture';

export function optionModules(defaultVersion = '2') {
  return ['1', '2'].map((version) => {
    const latest = version === '2';
    const options = [
      { key: 'hints', type: 'boolean', label: '提示', description: '允许显示游戏提示。', default: !latest },
      { key: 'style', type: 'enum', label: '节奏', default: latest ? 'quick' : 'classic', choices: [
        { value: latest ? 'quick' : 'classic', label: latest ? '快速' : '经典' },
        { value: 'relaxed', label: '从容' },
      ] },
      { key: 'rounds', type: 'integer', label: '奖励轮数', default: latest ? 2 : 1, min: 0, max: latest ? 12 : 6 },
    ] satisfies GameOptionDefinition[];
    return defineGame<z.infer<typeof stateSchema>, never>(
      { id: optionGameId, version, default: version === defaultVersion, name: '玩法验收模块', minPlayers: 1, maxPlayers: 3 }, {
      options,
      crossSession: { absence: 'wait-for-return', restore: (state) => ({ ...state, restores: state.restores + 1 }) },
      parseState: (state) => stateSchema.parse(state),
      parseMove: () => undefined,
      setup: ({ options }) => stateSchema.parse({ ...options, restores: 0 }),
      applyMove: () => ({ ok: false }),
      viewerState: (state) => ({ summary: `玩法验收版本 ${version}`, details: state, actions: [] }),
      getResult: () => null,
    });
  });
}
