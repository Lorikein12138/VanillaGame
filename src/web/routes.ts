import type { MatchBinding } from '../shared/platform.ts';
import { riskGame, riskGameSlug } from '../shared/risk-300.ts';

const gamePath = (id: string) => `/${encodeURIComponent(id === riskGame.id ? riskGameSlug : id)}`;

export const gameUrl = (id: string) => `${gamePath(id)}/lobby`;
export const roomUrl = (gameId: string, number: string, started = false) =>
  `${gamePath(gameId)}/${started ? 'game' : 'room'}/${encodeURIComponent(number)}`;
export const privateInviteUrl = (gameId: string, number: string, code: string) =>
  `${roomUrl(gameId, number)}/${encodeURIComponent(code)}`;
export const resultsUrl = (id: string) => `/results/${encodeURIComponent(id)}`;

export const consoleRoutes = { platform: '/console', games: '/console/games', mail: '/console/mail' } as const;
export type ConsoleSection = keyof typeof consoleRoutes;

export function consoleRoute(path: string): ConsoleSection | 'login' | undefined {
  switch (path.replace(/\/$/, '')) {
    case consoleRoutes.platform: return 'platform';
    case consoleRoutes.games: return 'games';
    case consoleRoutes.mail: return 'mail';
    case '/console/login': return 'login';
  }
}

export function matchQuery({ matchId, presenceGeneration }: MatchBinding) {
  return new URLSearchParams({ matchId, presenceGeneration: String(presenceGeneration) }).toString();
}

export function canonicalPage(url: URL) {
  if (url.pathname === '/') resolveLegacyPage(url);
  if (/^\/[^/]+\/lobby\/create$/.test(url.pathname)) url.pathname = url.pathname.slice(0, -'/create'.length);
  const [, game, route] = /^\/([^/]+)(\/(?:lobby(?:\/invite)?|room\/[^/]+(?:\/[^/]+)?|game\/[^/]+)\/?)$/.exec(url.pathname) ?? [];
  if (pathSegment(game) === riskGame.id) url.pathname = gamePath(riskGame.id) + route;
  if (url.pathname === '/invite/resume') {
    url.pathname = '/';
    url.search = '';
    url.hash = '';
  }
  if (/^\/(?:my-)?matches\/?$/.test(url.pathname)) url.pathname = '/matches';
  const consolePage = consoleRoute(url.pathname);
  if (consolePage) {
    url.pathname = consolePage === 'login' ? '/console/login' : consoleRoutes[consolePage];
    url.search = '';
    url.hash = '';
  }
  if (url.pathname === '/account') {
    const destination = url.hash === '#my-rooms-heading' ? '/matches' : url.hash === '#results-heading' ? '/results' : null;
    if (destination) {
      url.pathname = destination;
      url.hash = '';
    }
  }
  return url;
}

function resolveLegacyPage(url: URL) {
  const query = url.searchParams;
  const view = query.get('view');
  let path: string;
  switch (view) {
    case 'account': case 'login': case 'register': case 'forgot': case 'verify': case 'reset':
      path = `/${view}`;
      break;
    case 'admin':
      path = '/console';
      break;
    case 'invite':
      path = query.get('kind') === 'resume' ? '/invite/resume' : '/invite';
      query.delete('kind');
      break;
    case 'room':
      path = `/rooms/${encodeURIComponent(query.get('id') || 'missing')}`;
      query.delete('id');
      break;
    case 'results':
      path = resultsUrl(query.get('player') || 'missing');
      query.delete('player');
      break;
    case 'create':
      path = gameUrl(query.get('game') || 'missing');
      query.delete('game');
      break;
    default:
      return;
  }
  query.delete('view');
  url.pathname = path;
}

export function pathSegment(value = '') {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

export function gameIdFromPath(segment: string) {
  const game = pathSegment(segment);
  return game === riskGameSlug ? riskGame.id : game;
}
