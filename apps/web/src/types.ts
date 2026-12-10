// Response shapes of the management API (docs/API.md, docs/openapi.json). A contract test
// (test/contract.test.ts) checks these keys against the generated OpenAPI document.

export type Level = 'fatal' | 'error' | 'warning' | 'info';
export type IssueStatus = 'unresolved' | 'resolved' | 'ignored';
export type ProjectRole = 'owner' | 'member' | 'admin';

export interface User {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export interface ProjectRef {
  id: string;
  slug: string;
  name: string;
  role: ProjectRole;
}

export interface Me {
  user: User;
  projects: ProjectRef[];
}

export interface Issue {
  id: string;
  projectId: string;
  type: string;
  title: string;
  culprit: string | null;
  level: Level;
  status: IssueStatus;
  firstSeen: string;
  lastSeen: string;
  eventCount: number;
  firstRelease: string | null;
  lastRelease: string | null;
  resolvedInRelease: string | null;
  resolvedAt: string | null;
  ignoredUntil: { untilEventCount?: number; untilDate?: string } | null;
  regressedAt: string | null;
  assigneeId: string | null;
}

export interface IssueListItem extends Issue {
  /** Events per hour over the last 24 hours, oldest first. */
  stats24h: number[];
}

export interface IssueList {
  issues: IssueListItem[];
  nextCursor: string | null;
}

export type IssueSummary = Record<IssueStatus, number>;

export interface PublicKey {
  id: string;
  publicKey: string;
  label: string | null;
  createdAt: string;
  revokedAt: string | null;
  /** Null once revoked. */
  dsn: string | null;
}
