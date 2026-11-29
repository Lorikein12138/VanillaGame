export const gameUrl = (id: string) => `/${encodeURIComponent(id)}/lobby`;
export const createRoomUrl = (gameId: string) => `${gameUrl(gameId)}/create`;
export const roomUrl = (gameId: string, number: string, started = false) =>
  `/${encodeURIComponent(gameId)}/${started ? 'game' : 'room'}/${encodeURIComponent(number)}`;
export const privateInviteUrl = (gameId: string, number: string, code: string) =>
  `${roomUrl(gameId, number)}/${encodeURIComponent(code)}`;
export const resultsUrl = (id: string) => `/results/${encodeURIComponent(id)}`;

export function canonicalPage(url: URL) {
  if (url.pathname === '/') resolveLegacyPage(url);
  if (/^\/(?:my-)?matches\/?$/.test(url.pathname)) url.pathname = '/matches';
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
      path = createRoomUrl(query.get('game') || 'missing');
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
