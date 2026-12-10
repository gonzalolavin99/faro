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

export interface IssueDetail extends Issue {
  fingerprint: string;
  fingerprintVersion: number;
  /** What was hashed: explains the grouping. */
  fingerprintInput: string;
  mergedFingerprints: number;
  latestEvent: StoredEvent | null;
}

export interface EventSummary {
  eventId: string;
  receivedAt: string;
  occurredAt: string;
  release: string | null;
  environment: string | null;
  level: Level;
  message: string | null;
  userId: string | null;
}

export interface EventList {
  events: EventSummary[];
  nextCursor: string | null;
}

// ---- stored event payload (packages/protocol, after server-side normalization) ----
// Every field is treated as optional and untrusted: it comes from the instrumented app.

export interface Frame {
  file?: string;
  function?: string;
  line?: number;
  column?: number;
  inApp?: boolean;
  module?: string;
  /** Set when a source map resolved this frame: what the browser reported. */
  minified?: Frame;
  /** A minified frame no source map could resolve. */
  unresolved?: boolean;
}

export interface ExceptionInfo {
  type?: string;
  message?: string;
  stack?: Frame[];
  rawStack?: string;
  cause?: ExceptionInfo;
}

export interface Breadcrumb {
  timestamp?: string;
  category?: string;
  level?: Level;
  message?: string;
  data?: Record<string, string | number | boolean | null>;
}

export interface NameVersion {
  name?: string;
  version?: string;
}

export interface StoredEvent {
  eventId?: string;
  timestamp?: string;
  platform?: string;
  level?: Level;
  release?: string;
  environment?: string;
  exception?: ExceptionInfo;
  message?: string;
  breadcrumbs?: Breadcrumb[];
  context?: {
    runtime?: NameVersion;
    os?: NameVersion;
    browser?: NameVersion;
    url?: string;
    route?: string;
  };
  user?: { id?: string };
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  sdk?: NameVersion;
}

export type CountsRange = '24h' | '7d' | '30d' | '90d';

export interface Counts {
  interval: 'hour' | 'day';
  points: { time: string; count: number }[];
}

export interface TagDistribution {
  key: string;
  total: number;
  values: { value: string; count: number; lastSeen: string }[];
}

export type StatusChange =
  | { status: 'resolved'; inNextRelease?: boolean }
  | { status: 'ignored'; untilEvents?: number; untilDate?: string }
  | { status: 'unresolved' };
