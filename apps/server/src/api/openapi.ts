import { z } from 'zod';
import { createRuleBody, deliveriesQuery, ruleSchema, updateRuleBody } from './alert-routes.js';
import { loginBody, passwordBody, setupBody } from './auth-routes.js';
import {
  assignBody,
  countsQuery,
  countsResponse,
  eventListQuery,
  eventListResponse,
  issueDetailResponse,
  issueListQuery,
  issueListResponse,
  issueSchema,
  mergeBody,
  statusBody,
  tagsQuery,
  tagsResponse,
} from './issue-routes.js';
import {
  auditQuery,
  createProjectBody,
  keyBody,
  memberBody,
  tokenBody,
  updateProjectBody,
} from './project-routes.js';
import { releaseListQuery, versionSchema } from './release-routes.js';
import { createUserBody, updateUserBody } from './user-routes.js';

type Auth = 'none' | 'session' | 'session-or-token';

interface RouteDoc {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Fastify syntax (`:id`), relative to /api/v1. */
  path: string;
  summary: string;
  tag: string;
  auth: Auth;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Raw (non-JSON) request body, described in words. */
  rawBody?: string;
  response?: z.ZodType;
  status?: number;
}

/**
 * Every /api/v1 route, with the Zod schemas that validate it. A test fails when a route is
 * missing here, so the document cannot drift from the code.
 */
export const ROUTES: RouteDoc[] = [
  {
    method: 'get',
    path: '/auth/setup',
    summary: 'Is first-run setup needed?',
    tag: 'auth',
    auth: 'none',
  },
  {
    method: 'post',
    path: '/auth/setup',
    summary: 'Create the first admin and log in',
    tag: 'auth',
    auth: 'none',
    body: setupBody,
    status: 201,
  },
  {
    method: 'post',
    path: '/auth/login',
    summary: 'Log in (sets the session cookie)',
    tag: 'auth',
    auth: 'none',
    body: loginBody,
  },
  {
    method: 'post',
    path: '/auth/logout',
    summary: 'Log out',
    tag: 'auth',
    auth: 'none',
    status: 204,
  },
  {
    method: 'get',
    path: '/auth/me',
    summary: 'Current user and their projects',
    tag: 'auth',
    auth: 'session',
  },
  {
    method: 'post',
    path: '/auth/password',
    summary: 'Change your password (ends other sessions)',
    tag: 'auth',
    auth: 'session',
    body: passwordBody,
    status: 204,
  },

  { method: 'get', path: '/users', summary: 'List users (admins)', tag: 'users', auth: 'session' },
  {
    method: 'post',
    path: '/users',
    summary: 'Create a user (admins)',
    tag: 'users',
    auth: 'session',
    body: createUserBody,
    status: 201,
  },
  {
    method: 'patch',
    path: '/users/:userId',
    summary: 'Rename, promote or disable a user (admins)',
    tag: 'users',
    auth: 'session',
    body: updateUserBody,
  },

  {
    method: 'get',
    path: '/projects',
    summary: 'Projects you belong to (admins: all)',
    tag: 'projects',
    auth: 'session',
  },
  {
    method: 'post',
    path: '/projects',
    summary: 'Create a project (admins)',
    tag: 'projects',
    auth: 'session',
    body: createProjectBody,
    status: 201,
  },
  {
    method: 'get',
    path: '/projects/:projectId',
    summary: 'Project with settings',
    tag: 'projects',
    auth: 'session',
  },
  {
    method: 'patch',
    path: '/projects/:projectId',
    summary: 'Rename or change settings (owners)',
    tag: 'projects',
    auth: 'session',
    body: updateProjectBody,
  },
  {
    method: 'get',
    path: '/projects/:projectId/members',
    summary: 'Members',
    tag: 'projects',
    auth: 'session',
  },
  {
    method: 'post',
    path: '/projects/:projectId/members',
    summary: 'Add a member or change their role (owners)',
    tag: 'projects',
    auth: 'session',
    body: memberBody,
  },
  {
    method: 'delete',
    path: '/projects/:projectId/members/:userId',
    summary: 'Remove a member (owners)',
    tag: 'projects',
    auth: 'session',
    status: 204,
  },
  {
    method: 'get',
    path: '/projects/:projectId/keys',
    summary: 'Public ingest keys and DSNs',
    tag: 'projects',
    auth: 'session',
  },
  {
    method: 'post',
    path: '/projects/:projectId/keys',
    summary: 'Create a public ingest key (owners)',
    tag: 'projects',
    auth: 'session',
    body: keyBody,
    status: 201,
  },
  {
    method: 'delete',
    path: '/projects/:projectId/keys/:keyId',
    summary: 'Revoke a public key (owners)',
    tag: 'projects',
    auth: 'session',
    status: 204,
  },
  {
    method: 'get',
    path: '/projects/:projectId/tokens',
    summary: 'Secret API tokens, without the secrets (owners)',
    tag: 'projects',
    auth: 'session',
  },
  {
    method: 'post',
    path: '/projects/:projectId/tokens',
    summary: 'Create a token; shown once (owners)',
    tag: 'projects',
    auth: 'session',
    body: tokenBody,
    status: 201,
  },
  {
    method: 'delete',
    path: '/projects/:projectId/tokens/:tokenId',
    summary: 'Revoke a token (owners)',
    tag: 'projects',
    auth: 'session',
    status: 204,
  },
  {
    method: 'get',
    path: '/projects/:projectId/audit',
    summary: 'Audit log, newest first (owners)',
    tag: 'projects',
    auth: 'session',
    query: auditQuery,
  },

  {
    method: 'get',
    path: '/projects/:projectId/releases',
    summary: 'Releases, newest first',
    tag: 'releases',
    auth: 'session-or-token',
    query: releaseListQuery,
  },
  {
    method: 'post',
    path: '/projects/:projectId/releases',
    summary: 'Create a release (token: releases:write)',
    tag: 'releases',
    auth: 'session-or-token',
    body: z.object({ version: versionSchema }),
    status: 201,
  },
  {
    method: 'get',
    path: '/projects/:projectId/releases/:version/sourcemaps',
    summary: 'Source maps of a release',
    tag: 'releases',
    auth: 'session-or-token',
  },
  {
    method: 'put',
    path: '/projects/:projectId/releases/:version/sourcemaps',
    summary: 'Upload or replace a source map (token: sourcemaps:write)',
    tag: 'releases',
    auth: 'session-or-token',
    query: z.object({
      name: z.string().describe('URL of the minified file: ~/assets/app.js or a full URL'),
    }),
    rawBody: 'The source map JSON; `Content-Encoding: gzip` allowed',
    status: 201,
  },

  {
    method: 'get',
    path: '/projects/:projectId/issues',
    summary: 'List and filter issues (keyset cursor)',
    tag: 'issues',
    auth: 'session',
    query: issueListQuery,
    response: issueListResponse,
  },
  {
    method: 'get',
    path: '/projects/:projectId/issues/summary',
    summary: 'Issue counts per status',
    tag: 'issues',
    auth: 'session',
    response: z.object({ unresolved: z.number(), resolved: z.number(), ignored: z.number() }),
  },
  {
    method: 'get',
    path: '/issues/:issueId',
    summary: 'Issue detail with the latest event',
    tag: 'issues',
    auth: 'session',
    response: issueDetailResponse,
  },
  {
    method: 'patch',
    path: '/issues/:issueId',
    summary: 'Assign to a project member (or null)',
    tag: 'issues',
    auth: 'session',
    body: assignBody,
    response: issueSchema,
  },
  {
    method: 'get',
    path: '/issues/:issueId/events',
    summary: 'Events of an issue, newest first',
    tag: 'issues',
    auth: 'session',
    query: eventListQuery,
    response: eventListResponse,
  },
  {
    method: 'get',
    path: '/issues/:issueId/events/:eventId',
    summary: 'One event with its full payload',
    tag: 'issues',
    auth: 'session',
  },
  {
    method: 'get',
    path: '/issues/:issueId/counts',
    summary: 'Events over time',
    tag: 'issues',
    auth: 'session',
    query: countsQuery,
    response: countsResponse,
  },
  {
    method: 'get',
    path: '/issues/:issueId/tags',
    summary: 'Top values of each tag',
    tag: 'issues',
    auth: 'session',
    query: tagsQuery,
    response: tagsResponse,
  },
  {
    method: 'post',
    path: '/issues/:issueId/status',
    summary: 'Resolve, ignore or reopen',
    tag: 'issues',
    auth: 'session',
    body: statusBody,
    response: issueSchema,
  },
  {
    method: 'post',
    path: '/issues/merge',
    summary: 'Merge issues into one',
    tag: 'issues',
    auth: 'session',
    body: mergeBody,
    response: issueSchema,
  },
  {
    method: 'get',
    path: '/projects/:projectId/alert-rules',
    summary: 'Alert rules (owners)',
    tag: 'alerts',
    auth: 'session',
    response: z.object({ rules: z.array(ruleSchema) }),
  },
  {
    method: 'post',
    path: '/projects/:projectId/alert-rules',
    summary: 'Create an alert rule; a webhook secret is returned once (owners)',
    tag: 'alerts',
    auth: 'session',
    body: createRuleBody,
    response: ruleSchema,
    status: 201,
  },
  {
    method: 'patch',
    path: '/projects/:projectId/alert-rules/:ruleId',
    summary: 'Change an alert rule or rotate its secret (owners)',
    tag: 'alerts',
    auth: 'session',
    body: updateRuleBody,
    response: ruleSchema,
  },
  {
    method: 'delete',
    path: '/projects/:projectId/alert-rules/:ruleId',
    summary: 'Delete an alert rule and its pending deliveries (owners)',
    tag: 'alerts',
    auth: 'session',
    status: 204,
  },
  {
    method: 'post',
    path: '/projects/:projectId/alert-rules/:ruleId/test',
    summary: 'Queue a test delivery (owners)',
    tag: 'alerts',
    auth: 'session',
    response: z.object({ deliveryId: z.string() }),
    status: 202,
  },
  {
    method: 'get',
    path: '/projects/:projectId/alert-deliveries',
    summary: 'Recent alert deliveries with their state and last error (owners)',
    tag: 'alerts',
    auth: 'session',
    query: deliveriesQuery,
  },
];

/** JSON Schema 2020-12, the dialect of OpenAPI 3.1. */
const jsonSchema = (s: z.ZodType, io: 'input' | 'output'): Record<string, unknown> => {
  const schema: Record<string, unknown> = { ...z.toJSONSchema(s, { io, unrepresentable: 'any' }) };
  delete schema.$schema; // the document's dialect already says it
  return schema;
};

const errorSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
      required: ['code', 'message'],
    },
  },
  required: ['error'],
};

/** Build the OpenAPI 3.1 document of the management API. */
export function buildOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of ROUTES) {
    const path = `/api/v1${r.path.replace(/:(\w+)/g, '{$1}')}`;
    const parameters: Record<string, unknown>[] = [...r.path.matchAll(/:(\w+)/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    if (r.query) {
      const q = jsonSchema(r.query, 'input') as unknown as {
        properties?: Record<string, Record<string, unknown>>;
        required?: string[];
      };
      for (const [name, schema] of Object.entries(q.properties ?? {})) {
        const { description, ...rest } = schema;
        parameters.push({
          name,
          in: 'query',
          required: q.required?.includes(name) ?? false,
          ...(description !== undefined ? { description } : {}),
          schema: rest,
        });
      }
    }
    const security =
      r.auth === 'none'
        ? []
        : r.auth === 'session'
          ? [{ session: [] }]
          : [{ session: [] }, { token: [] }];
    const okStatus = String(r.status ?? 200);
    const op: Record<string, unknown> = {
      summary: r.summary,
      tags: [r.tag],
      security,
      ...(parameters.length > 0 ? { parameters } : {}),
      responses: {
        [okStatus]:
          okStatus === '204'
            ? { description: 'Done' }
            : {
                description: 'OK',
                ...(r.response
                  ? {
                      content: { 'application/json': { schema: jsonSchema(r.response, 'output') } },
                    }
                  : {}),
              },
        default: {
          description: 'Error',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
    };
    if (r.body) {
      op.requestBody = {
        required: true,
        content: { 'application/json': { schema: jsonSchema(r.body, 'input') } },
      };
    } else if (r.rawBody) {
      op.requestBody = {
        required: true,
        description: r.rawBody,
        content: { 'application/json': { schema: { type: 'object' } } },
      };
    }
    paths[path] ??= {};
    paths[path][r.method] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'faro management API',
      version: '1',
      description:
        'Dashboard and CI API. Mutating requests with a session cookie need the `x-faro-csrf` header. Errors: `{ error: { code, message, details? } }`. See docs/API.md.',
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: 'faro_session' },
        token: { type: 'http', scheme: 'bearer', description: 'Secret API token (fat_…)' },
      },
      schemas: { Error: errorSchema },
    },
    paths,
  };
}
