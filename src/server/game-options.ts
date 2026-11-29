import type { GameOptionDefinition, GameOptions, GameOptionValues } from '../shared/platform.ts';
import type { GameModule } from './game-module.ts';
import { HttpError, jsonBodyLimit, maxRulesRevision } from './schemas.ts';

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(value)
    && value !== 'prototype' && !Object.hasOwn(Object.prototype, value);
}

function labelText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validValue(definition: GameOptionDefinition, value: unknown): value is GameOptionValues[string] {
  switch (definition.type) {
    case 'boolean': return typeof value === 'boolean';
    case 'enum': return definition.choices.some((choice) => choice.value === value);
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value) && value >= definition.min && value <= definition.max;
  }
}

function longestValue(definition: GameOptionDefinition): GameOptionValues[string] {
  switch (definition.type) {
    case 'boolean': return false;
    case 'enum': return definition.choices.reduce((longest, { value }) => value.length > longest.length ? value : longest, '');
    case 'integer': return String(definition.min).length >= String(definition.max).length ? definition.min : definition.max;
  }
}

export function registerGameOptions(game: GameModule): GameOptions {
  function invalid(): never {
    throw new Error(`Invalid game options for ${game.summary.id}@${game.summary.version}`);
  }

  const source = game.options === undefined ? [] : game.options;
  if (!Array.isArray(source)) invalid();
  const keys = new Set<string>();
  const definitions = Array.from(source, (definition: GameOptionDefinition): GameOptionDefinition => {
    if (!definition || !identifier(definition.key) || keys.has(definition.key) || !labelText(definition.label)
      || (definition.description !== undefined && !labelText(definition.description))) invalid();
    const { key, label, description, type } = definition;
    keys.add(key);
    const common = { key, label, description };
    switch (type) {
      case 'boolean':
        if (!validValue(definition, definition.default)) invalid();
        return { ...common, type, default: definition.default };
      case 'enum': {
        if (!Array.isArray(definition.choices) || !definition.choices.length) invalid();
        const values = new Set<string>();
        const choices = Array.from(definition.choices, (choice: { value: string; label: string }) => {
          if (!choice || !identifier(choice.value) || values.has(choice.value) || !labelText(choice.label)) invalid();
          values.add(choice.value);
          return { value: choice.value, label: choice.label };
        });
        if (!values.has(definition.default)) invalid();
        return { ...common, type, choices, default: definition.default };
      }
      case 'integer':
        if (!Number.isSafeInteger(definition.min) || !Number.isSafeInteger(definition.max)
          || !validValue(definition, definition.default)) invalid();
        return { ...common, type, min: definition.min, max: definition.max, default: definition.default };
      default: return invalid();
    }
  });
  const largestSave = { action: 'game-options', expectedRulesRevision: maxRulesRevision,
    options: Object.fromEntries(definitions.map((definition) => [definition.key, longestValue(definition)])) };
  if (Buffer.byteLength(JSON.stringify(largestSave)) > jsonBodyLimit) {
    throw new Error(`Invalid game options for ${game.summary.id}@${game.summary.version}: save exceeds ${jsonBodyLimit} bytes`);
  }
  return { definitions, values: Object.freeze(Object.fromEntries(definitions.map(({ key, default: value }) => [key, value]))) };
}

export function parseGameOptions(definitions: GameOptions['definitions'], input: unknown): GameOptionValues {
  function invalid(): never {
    throw new HttpError(400, 'INVALID_GAME_OPTIONS', '请检查游戏设置是否完整并符合该版本的玩法。');
  }

  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype
    || Object.keys(input).length !== definitions.length) invalid();
  const options = input as Record<string, unknown>;
  return Object.fromEntries(definitions.map((definition) => {
    const value = options[definition.key];
    if (!Object.hasOwn(options, definition.key) || !validValue(definition, value)) invalid();
    return [definition.key, value];
  }));
}
