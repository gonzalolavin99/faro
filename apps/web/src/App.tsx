import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, isUnauthenticated } from './api';
import { ErrorNotice } from './components/ErrorNotice';
import { Layout } from './components/Layout';
import { LoginPage, SetupPage } from './pages/AuthPages';
import { IssuesPage } from './pages/IssuesPage';
import { IssueDetailPage } from './pages/IssueDetailPage';
import { NoProjectsPage, NotFoundPage } from './pages/OtherPages';
import { ME_KEY } from './query';
import { matchPath, useRouter } from './router';
import type { Me } from './types';

const LAST_PROJECT_KEY = 'faro.lastProject';

function remember(projectId: string) {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, projectId);
  } catch {
    // optional
  }
}

function lastProject(): string | null {
  try {
    return localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

/** `null` when logged out, so a 401 is a state rather than an error. */
async function fetchMe(): Promise<Me | null> {
  try {
    return await api.me();
  } catch (err) {
    if (isUnauthenticated(err)) return null;
    throw err;
  }
}

export function App() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ME_KEY, queryFn: fetchMe });
  const loggedOut = me.data === null;
  useEffect(() => {
    // Logged out or session expired: forget everything cached for the previous user, so the
    // next one never sees it. Runs after the pages that used it have unmounted.
    if (loggedOut) {
      qc.removeQueries({
        predicate: (q) => q.queryKey[0] !== ME_KEY[0] && q.queryKey[0] !== 'setup',
      });
    }
  }, [loggedOut, qc]);
  const setup = useQuery({
    queryKey: ['setup'],
    queryFn: api.setupStatus,
    enabled: me.data === null,
  });

  if (me.isPending || (me.data === null && setup.isPending)) {
    return (
      <p className="splash" role="status">
        Loading…
      </p>
    );
  }
  if (me.isError || setup.isError) {
    return (
      <main id="main" className="auth">
        <ErrorNotice
          error={me.error ?? setup.error}
          onRetry={() => {
            void me.refetch();
            if (me.data === null) void setup.refetch();
          }}
        />
      </main>
    );
  }
  if (me.data === null) return setup.data?.setupRequired ? <SetupPage /> : <LoginPage />;
  return <Routes me={me.data} />;
}

function Routes({ me }: { me: Me }) {
  const qc = useQueryClient();
  const { location, navigate } = useRouter();
  const path = location.pathname;
  const projectMatch = matchPath('/projects/:projectId/issues', path);
  const issueMatch = matchPath('/issues/:issueId', path);
  const issueId = issueMatch?.issueId;
  // Same query as the issue page (shared cache): tells the header which project it belongs to.
  const issue = useQuery({
    queryKey: ['issue', issueId],
    queryFn: () => api.issue(issueId ?? ''),
    enabled: issueId !== undefined,
  });
  const projectId = projectMatch?.projectId ?? (issueId ? issue.data?.projectId : undefined);
  const project = me.projects.find((p) => p.id === projectId);

  // "/" opens the last used project (or the first one).
  const home = path === '/' || path === '/projects';
  const target =
    me.projects.find((p) => p.id === lastProject()) ??
    (me.projects.length > 0 ? me.projects[0] : undefined);
  useEffect(() => {
    // Query observers are notified asynchronously: right after logout this can still render
    // with the old user while the URL is already "/". The cache is current.
    if (qc.getQueryData(ME_KEY) === null) return;
    if (home && target)
      navigate(`/projects/${encodeURIComponent(target.id)}/issues`, { replace: true });
  }, [home, target, navigate, qc]);
  useEffect(() => {
    if (project) remember(project.id);
  }, [project]);

  let content;
  if (home) content = target ? null : <NoProjectsPage me={me} />;
  else if (projectMatch)
    content = project ? <IssuesPage project={project} /> : <NotFoundPage what="Project" />;
  else if (issueId) content = <IssueDetailPage issueId={issueId} />;
  else content = <NotFoundPage />;

  return (
    <Layout me={me} projectId={project?.id}>
      {content}
    </Layout>
  );
}
