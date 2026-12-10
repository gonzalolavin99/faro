// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Link, matchPath, useRouter } from '../src/router';
import { renderApp } from './helpers';

afterEach(cleanup);

function Where() {
  const { location, navigate } = useRouter();
  return (
    <>
      <p data-testid="where">
        {location.pathname + (location.search.size ? `?${location.search.toString()}` : '')}
      </p>
      <Link to="/projects/7/issues?status=resolved">resolved</Link>
      <button
        type="button"
        onClick={() => {
          navigate('https://evil.example/phish');
        }}
      >
        external
      </button>
    </>
  );
}

describe('router', () => {
  it('matches patterns and decodes params', () => {
    expect(matchPath('/projects/:projectId/issues', '/projects/12/issues')).toEqual({
      projectId: '12',
    });
    expect(matchPath('/issues/:id', '/issues/a%20b')).toEqual({ id: 'a b' });
    expect(matchPath('/issues/:id', '/issues/%E0%A4%A')).toBeNull();
    expect(matchPath('/issues/:id', '/issues/1/events')).toBeNull();
    expect(matchPath('/projects/:id/issues', '/projects/1/keys')).toBeNull();
  });

  it('navigates client-side on plain clicks and follows back/forward', () => {
    renderApp(<Where />, '/');
    fireEvent.click(screen.getByRole('link', { name: 'resolved' }));
    expect(screen.getByTestId('where').textContent).toBe('/projects/7/issues?status=resolved');
    expect(window.location.pathname).toBe('/projects/7/issues');
    act(() => {
      window.history.replaceState(null, '', '/elsewhere');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.getByTestId('where').textContent).toBe('/elsewhere');
  });

  it('leaves modified clicks (new tab) to the browser', () => {
    renderApp(<Where />, '/');
    const link = screen.getByRole('link', { name: 'resolved' });
    expect(link.getAttribute('href')).toBe('/projects/7/issues?status=resolved');
    // Record whether the router prevented the default, then stop jsdom from navigating.
    let preventedByRouter: boolean | undefined;
    const spy = (e: Event) => {
      preventedByRouter = e.defaultPrevented;
      e.preventDefault();
    };
    window.addEventListener('click', spy);
    fireEvent.click(link, { ctrlKey: true });
    window.removeEventListener('click', spy);
    expect(preventedByRouter).toBe(false);
    expect(screen.getByTestId('where').textContent).toBe('/');
  });

  it('never navigates to another origin', () => {
    renderApp(<Where />, '/');
    fireEvent.click(screen.getByRole('button', { name: 'external' }));
    expect(window.location.href).toBe('http://localhost:3000/');
    expect(screen.getByTestId('where').textContent).toBe('/');
  });
});
