import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';
import { api } from '../api';
import { ME_KEY } from '../query';
import { Link, useRouter } from '../router';
import { useTheme, type ThemeChoice } from '../theme';
import type { Me } from '../types';

export function Layout({
  me,
  projectId,
  children,
}: {
  me: Me;
  projectId: string | undefined;
  children: ReactNode;
}) {
  const { navigate, location } = useRouter();
  // After a client-side navigation, move focus to the new page like a full load would
  // (screen readers announce it; Tab starts from the content). Not on the first render.
  const mainRef = useRef<HTMLElement>(null);
  const firstPath = useRef(location.pathname);
  useEffect(() => {
    if (location.pathname === firstPath.current) return;
    firstPath.current = '';
    mainRef.current?.focus();
  }, [location.pathname]);
  const { theme, setTheme } = useTheme();
  const qc = useQueryClient();
  const logout = useMutation({
    mutationFn: api.logout,
    onSettled: () => {
      // Back to the login screen (<App> then drops this user's cached responses).
      qc.setQueryData(ME_KEY, null);
      navigate('/', { replace: true });
    },
  });

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="faro home">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 32 32">
            <path d="M13 26h6l-1-14h-4z" fill="currentColor" />
            <path d="M12 12h8l-4-5z" className="brand-light" />
          </svg>
          faro
        </Link>
        {me.projects.length > 0 && (
          <label className="field-inline">
            <span className="visually-hidden">Project</span>
            <select
              value={projectId ?? ''}
              onChange={(e) => {
                navigate(`/projects/${encodeURIComponent(e.target.value)}/issues`);
              }}
            >
              {projectId === undefined && (
                <option value="" disabled>
                  Choose a project
                </option>
              )}
              {me.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="topbar-end">
          <label className="field-inline">
            <span className="visually-hidden">Theme</span>
            <select
              value={theme}
              onChange={(e) => {
                setTheme(e.target.value as ThemeChoice);
              }}
            >
              <option value="system">System theme</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <span className="user" title={me.user.email}>
            {me.user.name}
          </span>
          <button
            type="button"
            className="button"
            disabled={logout.isPending}
            onClick={() => {
              logout.mutate();
            }}
          >
            Log out
          </button>
        </div>
      </header>
      <main id="main" tabIndex={-1} ref={mainRef}>
        {children}
      </main>
    </div>
  );
}
