import { useSyncExternalStore } from 'react';
import { canonicalPage } from './routes.ts';

const changed = 'vanillagame:navigation';
let publishedHref = location.href;
let pageRevision = 0;
const applicationPage = /^\/(?:$|(?:account|matches|my-matches|results|login|register|verify|forgot|reset|console(?:\/(?:login|games|mail))?)\/?$|(?:results|rooms)\/[^/]+$|invite(?:\/resume)?$|[^/]+\/(?:lobby(?:\/(?:create|invite))?|room\/[^/]+(?:\/[^/]+)?|game\/[^/]+)$)/;

function normalizeAddress() {
  const url = canonicalPage(new URL(location.href));
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

export function navigate(href: string, options: { replace?: boolean; preserveView?: boolean } = {}) {
  const url = canonicalPage(new URL(href, location.href));
  if (url.href === location.href) return;
  if (options.replace) history.replaceState(history.state, '', url);
  else history.pushState(null, '', url);
  if (!options.preserveView) publishAddress();
}

export function currentPageGuard() {
  const origin = pageRevision;
  return () => origin === pageRevision;
}

export function navigationForCurrentPage(): typeof navigate {
  const isCurrent = currentPageGuard();
  return (href, options) => {
    if (isCurrent()) navigate(href, options);
  };
}

function publishAddress() {
  normalizeAddress();
  if (publishedHref === location.href) return;
  const previous = new URL(publishedHref);
  const current = new URL(location.href);
  const usesCredential = /^\/(?:verify|reset|invite(?:\/resume)?)$/.test(current.pathname);
  if (previous.pathname !== current.pathname || previous.search !== current.search || (usesCredential && previous.hash !== current.hash)) {
    pageRevision++;
  }
  publishedHref = location.href;
  window.dispatchEvent(new Event(changed));
}

function onClick(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = (event.target instanceof Element ? event.target.closest('a[href]') : null);
  if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== '_self') || link.hasAttribute('download')
    || link.relList.contains('external') || link.hasAttribute('data-document-navigation') || link.getAttribute('href')?.startsWith('#')) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || !applicationPage.test(url.pathname)) return;
  event.preventDefault();
  navigate(url.href);
}

export function setupNavigation() {
  publishAddress();
  window.addEventListener('popstate', publishAddress);
  window.addEventListener('hashchange', publishAddress);
  document.addEventListener('click', onClick);
}

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener(changed, listener);
  };
}

export function useLocation() {
  const href = useSyncExternalStore(subscribe, () => publishedHref);
  return new URL(href);
}
