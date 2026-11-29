export const gameUrl = (id: string) => `/${encodeURIComponent(id)}/lobby`;
export const createRoomUrl = (gameId: string) => `${gameUrl(gameId)}/create`;
export const roomUrl = (gameId: string, number: string, started = false) =>
  `/${encodeURIComponent(gameId)}/${started ? 'game' : 'room'}/${encodeURIComponent(number)}`;
export const privateInviteUrl = (gameId: string, number: string, code: string) =>
  `${roomUrl(gameId, number)}/${encodeURIComponent(code)}`;
export const resultsUrl = (id: string) => `/results/${encodeURIComponent(id)}`;

export function pagePath() {
  if (location.pathname !== '/') return location.pathname;
  const query = new URLSearchParams(location.search);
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
      path = createRoomUrl(query.get('game') || 'missing');
      query.delete('game');
      break;
    default:
      return '/';
  }
  query.delete('view');
  const search = query.toString();
  history.replaceState(history.state, '', `${path}${search ? `?${search}` : ''}${location.hash}`);
  return path;
}

export function pathSegment(value = '') {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}
