import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent, type ReactNode } from 'react';
import { api } from '../api';
import { ErrorNotice } from '../components/ErrorNotice';
import { ME_KEY } from '../query';

export const PASSWORD_MIN = 10; // same rule as the API (apps/server/src/auth/password.ts)

function AuthCard({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: string;
  children: ReactNode;
}) {
  return (
    <main id="main" className="auth">
      <div className="auth-card">
        <p className="brand brand-large" aria-hidden="true">
          faro
        </p>
        <h1>{title}</h1>
        {intro && <p className="muted">{intro}</p>}
        {children}
      </div>
    </main>
  );
}

export function LoginPage() {
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: api.login,
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    login.mutate({ email, password });
  };
  return (
    <AuthCard title="Log in">
      <form className="form" onSubmit={submit}>
        {login.isError && <ErrorNotice error={login.error} />}
        <label className="field">
          Email
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
        </label>
        <label className="field">
          Password
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
          />
        </label>
        <button type="submit" className="button button-primary" disabled={login.isPending}>
          {login.isPending ? 'Logging in…' : 'Log in'}
        </button>
      </form>
    </AuthCard>
  );
}

export function SetupPage() {
  const qc = useQueryClient();
  const hintId = useId();
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const setup = useMutation({
    mutationFn: api.setup,
    onSuccess: async () => {
      qc.setQueryData(['setup'], { setupRequired: false });
      await qc.invalidateQueries({ queryKey: ME_KEY });
    },
    onError: async () => {
      // Someone else may have finished the setup meanwhile (409 already_set_up).
      await qc.invalidateQueries({ queryKey: ['setup'] });
    },
  });
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setup.mutate({ email, name, password });
  };
  return (
    <AuthCard
      title="Welcome to faro"
      intro="Create the first account. It becomes the server's administrator."
    >
      <form className="form" onSubmit={submit}>
        {setup.isError && <ErrorNotice error={setup.error} />}
        <label className="field">
          Name
          <input
            autoComplete="name"
            required
            maxLength={200}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </label>
        <label className="field">
          Email
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
        </label>
        <label className="field">
          Password
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN}
            aria-describedby={hintId}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
          />
        </label>
        <p id={hintId} className="hint">
          At least {PASSWORD_MIN} characters.
        </p>
        <button type="submit" className="button button-primary" disabled={setup.isPending}>
          {setup.isPending ? 'Creating account…' : 'Create account'}
        </button>
      </form>
    </AuthCard>
  );
}
