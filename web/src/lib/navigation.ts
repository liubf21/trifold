import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type Navigation = {
  goal: string | null;
  view: 'graph' | 'list' | 'inbox' | 'global';
  point: string | null;
  tab: 'overview' | 'session';
  scope: 'replies' | 'index' | 'slice';
};

function read(hash: string): Navigation {
  const params = new URLSearchParams(hash.slice(1));
  const view = params.get('v');
  const scope = params.get('s');
  return {
    goal: params.get('g'),
    view: view === 'list' || view === 'inbox' || view === 'global' ? view : 'graph',
    point: params.get('p'),
    tab: params.get('t') === 'session' ? 'session' : 'overview',
    scope: scope === 'replies' || scope === 'slice' ? scope : 'index',
  };
}

function encode({ goal, view, point, tab, scope }: Navigation) {
  const params = new URLSearchParams();
  if (goal) params.set('g', goal);
  if (view !== 'graph') params.set('v', view);
  if (point && view !== 'global') {
    params.set('p', point);
    if (tab === 'session') params.set('t', tab);
    // The timeline filter outlives a visit to the details, as it does without a URL.
    if (scope !== 'index') params.set('s', scope);
  }
  return params.size ? '#' + params : '';
}

export function useNavigation() {
  const [hash, setHash] = useState(location.hash);
  const latest = useRef(hash);
  const route = useMemo(() => read(hash), [hash]);
  useEffect(() => {
    const restore = () => {
      latest.current = location.hash;
      setHash(location.hash);
    };
    window.addEventListener('popstate', restore);
    window.addEventListener('hashchange', restore);
    return () => {
      window.removeEventListener('popstate', restore);
      window.removeEventListener('hashchange', restore);
    };
  }, []);

  const navigate = useCallback((changes: Partial<Navigation>, replace = false) => {
    const current = read(latest.current);
    const next = { ...current, ...changes };
    const goalChanged = next.goal !== current.goal;
    if (next.view === 'global' || (goalChanged && changes.point === undefined)) next.point = null;
    if (next.point !== current.point) {
      next.tab = changes.tab ?? 'overview';
      next.scope = changes.scope ?? 'index';
    }
    const encoded = encode(next);
    if (encoded === latest.current) return;
    const push = goalChanged || next.view !== current.view || Boolean(next.point) !== Boolean(current.point);
    const url = location.pathname + location.search + encoded;
    try {
      if (push && !replace) history.pushState(null, '', url);
      else history.replaceState(history.state, '', url);
    } catch {
      // Keep navigating in memory when the browser blocks or rate-limits history writes.
    }
    latest.current = encoded;
    setHash(encoded);
  }, []);

  return { route, navigate };
}
