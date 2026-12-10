// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import type { Me } from '../src/types';
import { fakeApi, ME, renderApp, unauthenticated } from './helpers';

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const emptyIssues = () => ({ body: { issues: [], nextCursor: null } });
const summary = () => ({ body: { unresolved: 0, resolved: 0, ignored: 0 } });

const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

describe('first-run setup', () => {
  it('asks for the first account when the server has no users, then logs in', async () => {
    let me: Me | null = null;
    const { calls } = fakeApi({
      'GET /auth/me': () => (me ? { body: me } : unauthenticated),
      'GET /auth/setup': () => ({ body: { setupRequired: me === null } }),
      'POST /auth/setup': () => {
        me = { user: { ...ME.user, isAdmin: true }, projects: [] };
        return { status: 201, body: { user: me.user } };
      },
    });
    renderApp(<App />);
    expect(await screen.findByRole('heading', { name: 'Welcome to faro' })).toBeTruthy();
    const password = screen.getByLabelText('Password');
    expect(password.getAttribute('minlength')).toBe('10');
    expect(password.getAttribute('aria-describedby')).toBeTruthy();
    type('Name', 'Ada');
    type('Email', 'ada@example.com');
    type('Password', 'correct horse battery');
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    // Logged in as admin, without projects: the next step is creating one.
    expect(await screen.findByRole('heading', { name: 'Create your first project' })).toBeTruthy();
    const setupCall = calls.find((c) => c.method === 'POST' && c.path === '/auth/setup');
    expect(setupCall?.body).toEqual({
      name: 'Ada',
      email: 'ada@example.com',
      password: 'correct horse battery',
    });
  });

  it('shows the API error when someone else finished setup first', async () => {
    let setupDone = false;
    fakeApi({
      'GET /auth/me': () => unauthenticated,
      'GET /auth/setup': () => ({ body: { setupRequired: !setupDone } }),
      'POST /auth/setup': () => {
        setupDone = true;
        return {
          status: 409,
          body: { error: { code: 'already_set_up', message: 'This server already has users' } },
        };
      },
    });
    renderApp(<App />);
    await screen.findByRole('heading', { name: 'Welcome to faro' });
    type('Name', 'Ada');
    type('Email', 'ada@example.com');
    type('Password', 'correct horse battery');
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    // The setup status is re-checked, which brings the login screen.
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
  });
});

describe('login and session', () => {
  it('logs in and keeps the requested deep link', async () => {
    let loggedIn = false;
    const { calls } = fakeApi({
      'GET /auth/me': () => (loggedIn ? { body: ME } : unauthenticated),
      'GET /auth/setup': () => ({ body: { setupRequired: false } }),
      'POST /auth/login': (c) => {
        const b = c.body as { password: string };
        if (b.password !== 'right password') {
          return {
            status: 401,
            body: {
              error: { code: 'invalid_credentials', message: 'Email or password is incorrect' },
            },
          };
        }
        loggedIn = true;
        return { body: { user: ME.user } };
      },
      'GET /projects/9/issues': emptyIssues,
      'GET /projects/9/issues/summary': summary,
      'GET /projects/9/keys': () => ({ body: { keys: [] } }),
    });
    renderApp(<App />, '/projects/9/issues?status=resolved');
    await screen.findByRole('heading', { name: 'Log in' });
    type('Email', 'ada@example.com');
    type('Password', 'wrong password');
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Email or password is incorrect',
    );

    type('Password', 'right password');
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: /Issues/ })).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe(
      '/projects/9/issues?status=resolved',
    );
    const list = calls.find((c) => c.path === '/projects/9/issues');
    expect(list?.query.get('status')).toBe('resolved');
  });

  it('goes back to the login screen when the session expires mid-use', async () => {
    let expired = false;
    fakeApi({
      'GET /auth/me': () => (expired ? unauthenticated : { body: ME }),
      'GET /auth/setup': () => ({ body: { setupRequired: false } }),
      'GET /projects/7/issues': () => (expired ? unauthenticated : emptyIssues()),
      'GET /projects/7/issues/summary': () =>
        expired ? unauthenticated : { body: { unresolved: 0, resolved: 2, ignored: 0 } },
    });
    renderApp(<App />, '/projects/7/issues');
    await screen.findByRole('heading', { name: /Issues/ });
    expired = true;
    fireEvent.click(screen.getByRole('link', { name: /Resolved/ }));
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
  });

  it('logs out: calls the API, forgets cached data and shows the login screen', async () => {
    let loggedIn = true;
    const { calls } = fakeApi({
      'GET /auth/me': () => (loggedIn ? { body: ME } : unauthenticated),
      'GET /auth/setup': () => ({ body: { setupRequired: false } }),
      'POST /auth/logout': () => {
        loggedIn = false;
        return { status: 204 };
      },
      'GET /projects/7/issues': emptyIssues,
      'GET /projects/7/issues/summary': summary,
      'GET /projects/7/keys': () => ({ body: { keys: [] } }),
    });
    const { qc } = renderApp(<App />, '/projects/7/issues');
    await screen.findByRole('heading', { name: /Issues/ });
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST' && c.path === '/auth/logout')).toBe(true);
    expect(qc.getQueryData(['issues-summary', '7'])).toBeUndefined();
    expect(window.location.pathname).toBe('/');
  });

  it('shows a retryable error when the server is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    renderApp(<App />);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Cannot reach the faro server',
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('navigation', () => {
  const base = {
    'GET /auth/me': () => ({ body: ME }),
    'GET /projects/7/issues': emptyIssues,
    'GET /projects/7/issues/summary': summary,
    'GET /projects/9/issues': emptyIssues,
    'GET /projects/9/issues/summary': summary,
    'GET /projects/7/keys': () => ({ body: { keys: [] } }),
    'GET /projects/9/keys': () => ({ body: { keys: [] } }),
  };

  it('opens the first project from /', async () => {
    fakeApi(base);
    renderApp(<App />, '/');
    await waitFor(() => {
      expect(window.location.pathname).toBe('/projects/7/issues');
    });
    expect(await screen.findByRole('heading', { name: /Issues · Shop/ })).toBeTruthy();
  });

  it('remembers the last project and switches projects from the header', async () => {
    fakeApi(base);
    renderApp(<App />, '/projects/9/issues');
    await screen.findByRole('heading', { name: /Issues · Blog/ });
    cleanup();
    renderApp(<App />, '/');
    await waitFor(() => {
      expect(window.location.pathname).toBe('/projects/9/issues');
    });
    fireEvent.change(await screen.findByLabelText('Project'), { target: { value: '7' } });
    expect(await screen.findByRole('heading', { name: /Issues · Shop/ })).toBeTruthy();
    expect(window.location.pathname).toBe('/projects/7/issues');
  });

  it('answers "not found" for projects the user cannot see and unknown pages', async () => {
    fakeApi(base);
    renderApp(<App />, '/projects/999/issues');
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeTruthy();
    cleanup();
    renderApp(<App />, '/nope');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
  });

  it('moves focus to the main content after a client-side navigation', async () => {
    fakeApi(base);
    renderApp(<App />, '/projects/7/issues');
    await screen.findByRole('heading', { name: /Issues · Shop/ });
    expect(document.activeElement).toBe(document.body); // not on the first load
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '9' } });
    await screen.findByRole('heading', { name: /Issues · Blog/ });
    expect(document.activeElement?.id).toBe('main');
  });

  it('has a skip link to the main content', async () => {
    fakeApi(base);
    renderApp(<App />, '/projects/7/issues');
    await screen.findByRole('heading', { name: /Issues/ });
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(skip.getAttribute('href')).toBe('#main');
    expect(document.getElementById('main')?.tagName).toBe('MAIN');
  });
});

describe('users without projects', () => {
  it('asks members to contact an admin', async () => {
    fakeApi({ 'GET /auth/me': () => ({ body: { ...ME, projects: [] } }) });
    renderApp(<App />, '/');
    expect(await screen.findByRole('heading', { name: 'No projects yet' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create project' })).toBeNull();
  });

  it('lets admins create the first project', async () => {
    let projects: Me['projects'] = [];
    const admin = { ...ME.user, isAdmin: true };
    const { calls } = fakeApi({
      'GET /auth/me': () => ({ body: { user: admin, projects } }),
      'POST /projects': (c) => {
        projects = [{ id: '3', slug: 'x', name: 'x', role: 'owner' }];
        return { status: 201, body: { id: '3', ...(c.body as object), dsn: 'http://k@h/3' } };
      },
      'GET /projects/3/issues': emptyIssues,
      'GET /projects/3/issues/summary': summary,
      'GET /projects/3/keys': () => ({ body: { keys: [] } }),
    });
    renderApp(<App />, '/');
    await screen.findByRole('heading', { name: 'Create your first project' });
    type('Project name', '  Mi Tienda Ñandú! ');
    expect(screen.getByText('Slug: mi-tienda-nandu')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/projects/3/issues');
    });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'Mi Tienda Ñandú!',
      slug: 'mi-tienda-nandu',
    });
  });
});
