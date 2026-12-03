import { useEffect, useState } from 'react';

// Views over all projects live at #/, #/waiting, #/log; the views of one project at #/p/<project>/...
// A project view without a project in the hash (an old link: #/queue/auth) is the selected project's.
export type Route =
  | { view: 'overview' }
  | { view: 'waiting' }
  | { view: 'log'; project: string | null; task: string | null; queue: string | null }
  | { view: 'project'; project: string | null }
  | { view: 'queue'; project: string | null; queue: string; task: string | null; tab: 'tasks' | 'specs'; spec: string | null }
  | { view: 'commits'; project: string | null; hash: string | null }
  | { view: 'runs'; project: string | null; dir: string | null; file: string | null };

/** The project a route is about (null: a view over all projects, or the selected one). */
export function projectOf(route: Route): string | null {
  return 'project' in route ? route.project : null;
}

function projectView(parts: string[], project: string | null): Route {
  switch (parts[0]) {
    case 'queue':
      if (parts[1]) {
        if (parts[2] === 'specs') return { view: 'queue', project, queue: parts[1], task: null, tab: 'specs', spec: parts[3] ?? null };
        return { view: 'queue', project, queue: parts[1], task: parts[2] ?? null, tab: 'tasks', spec: null };
      }
      return { view: 'project', project };
    case 'commits':
      return { view: 'commits', project, hash: parts[1] ?? null };
    case 'runs':
      return { view: 'runs', project, dir: parts[1] ?? null, file: parts[2] ?? null };
    default:
      return { view: 'project', project };
  }
}

export function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  switch (parts[0]) {
    case 'p':
      return parts[1] ? projectView(parts.slice(2), parts[1]) : { view: 'overview' };
    case 'queue':
    case 'commits':
    case 'runs':
      return projectView(parts, null);
    case 'waiting':
      return { view: 'waiting' };
    case 'log':
      // #/log/<project>/<task>[/<queue>]: the log with that task's details open beside it
      return { view: 'log', project: parts[1] || null, task: parts[2] || null, queue: parts[3] || null };
    default:
      return { view: 'overview' };
  }
}

/** The selected project: project links without an explicit one go there. Set by the app on every render. */
let current: string | null = null;
export function setCurrentProject(id: string | null) {
  current = id;
}

export function href(route: Route): string {
  const e = encodeURIComponent;
  const at = (project: string | null) => {
    const id = project ?? current;
    return id ? `#/p/${e(id)}` : '#';
  };
  switch (route.view) {
    case 'overview':
      return '#/';
    case 'waiting':
      return '#/waiting';
    case 'log':
      return route.project && route.task ? `#/log/${e(route.project)}/${e(route.task)}${route.queue ? `/${e(route.queue)}` : ''}` : '#/log';
    case 'project':
      return at(route.project);
    case 'queue':
      if (route.tab === 'specs') return `${at(route.project)}/queue/${e(route.queue)}/specs${route.spec ? `/${e(route.spec)}` : ''}`;
      return `${at(route.project)}/queue/${e(route.queue)}${route.task ? `/${e(route.task)}` : ''}`;
    case 'commits':
      return `${at(route.project)}/commits${route.hash ? `/${e(route.hash)}` : ''}`;
    case 'runs':
      return `${at(route.project)}/runs${route.dir ? `/${e(route.dir)}${route.file ? `/${e(route.file)}` : ''}` : ''}`;
  }
}

/** A queue or a task of a project (the selected one when `project` is not given). */
export const taskHref = (queue: string, task: string | null = null, project: string | null = null) =>
  href({ view: 'queue', project, queue, task, tab: 'tasks', spec: null });

export const projectHref = (project: string) => href({ view: 'project', project });

/** The live log, optionally with a task of a project open beside it. */
export const logHref = (project: string | null = null, task: string | null = null, queue: string | null = null) =>
  href({ view: 'log', project, task, queue });

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(location.hash));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return route;
}
