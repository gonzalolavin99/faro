import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { api } from '../api';
import { ErrorNotice } from '../components/ErrorNotice';
import { ME_KEY } from '../query';
import { Link, useRouter } from '../router';
import type { Me } from '../types';

export function NotFoundPage({ what = 'Page' }: { what?: string }) {
  return (
    <div className="page empty">
      <h1>{what} not found</h1>
      <p className="muted">It does not exist or you do not have access to it.</p>
      <Link to="/">Go to your issues</Link>
    </div>
  );
}

const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // drop accents: "Ñandú" → "nandu"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);

/** Empty state for a user without projects: admins create one, others ask an admin. */
export function NoProjectsPage({ me }: { me: Me }) {
  const qc = useQueryClient();
  const { navigate } = useRouter();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: api.createProject,
    onSuccess: async (p) => {
      await qc.invalidateQueries({ queryKey: ME_KEY });
      navigate(`/projects/${encodeURIComponent(p.id)}/issues`);
    },
  });
  const slug = slugify(name);
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    create.mutate({ name: name.trim(), slug });
  };
  if (!me.user.isAdmin) {
    return (
      <div className="page empty">
        <h1>No projects yet</h1>
        <p className="muted">Ask an administrator of this faro server to add you to a project.</p>
      </div>
    );
  }
  return (
    <div className="page empty">
      <h1>Create your first project</h1>
      <p className="muted">A project is one app sending errors to faro.</p>
      <form className="form form-narrow" onSubmit={submit}>
        {create.isError && <ErrorNotice error={create.error} />}
        <label className="field">
          Project name
          <input
            required
            maxLength={200}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </label>
        {slug !== '' && <p className="hint">Slug: {slug}</p>}
        <button
          type="submit"
          className="button button-primary"
          disabled={create.isPending || slug === ''}
        >
          Create project
        </button>
      </form>
    </div>
  );
}
