import type { ColumnType, Generated } from 'kysely';

/** Kysely table types, kept in sync with src/migrations by hand (checked by tests). */

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type DefaultTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** bigint columns come back from `pg` as strings to avoid precision loss. */
type Id = ColumnType<string, never, never>;
type BigIntRef = ColumnType<string, string | number | bigint, string | number | bigint>;
type Counter = ColumnType<string, string | number | bigint | undefined, string | number | bigint>;
type Json<T = unknown> = ColumnType<T, string | T, string | T>;

export interface FaroMetaTable {
  key: string;
  value: string;
  updated_at: Generated<Date>;
}

export interface ProjectSettings {
  allowedOrigins?: string[];
  sampleRate?: number;
  rateLimitPerMinute?: number;
  retentionDays?: number;
  roots?: string[];
}

export interface ProjectsTable {
  id: Id;
  slug: string;
  name: string;
  settings: ColumnType<
    ProjectSettings,
    ProjectSettings | string | undefined,
    ProjectSettings | string
  >;
  created_at: DefaultTimestamp;
}

export interface ProjectKeysTable {
  id: Id;
  project_id: BigIntRef;
  public_key: string;
  label: ColumnType<string, string | undefined, string>;
  created_at: DefaultTimestamp;
  revoked_at: Timestamp | null;
}

export interface ApiTokensTable {
  id: Id;
  project_id: BigIntRef;
  token_hash: Buffer;
  scopes: string[];
  label: string;
  created_at: DefaultTimestamp;
  last_used_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_by: BigIntRef | null;
}

export type IssueStatus = 'unresolved' | 'resolved' | 'ignored';
export type IssueLevel = 'fatal' | 'error' | 'warning' | 'info';

/** Set when an issue is ignored; the worker re-opens it when a condition is met (FA-19). */
export interface IgnoreCondition {
  /** Absolute `event_count` at which the issue re-opens (count at ignore time + N). */
  untilEventCount?: number;
  /** ISO time after which a new event re-opens the issue. */
  untilDate?: string;
}

export interface IssuesTable {
  id: Id;
  project_id: BigIntRef;
  fingerprint: string;
  fingerprint_version: number;
  fingerprint_input: string;
  type: string;
  title: string;
  culprit: string | null;
  level: IssueLevel;
  status: ColumnType<IssueStatus, IssueStatus | undefined, IssueStatus>;
  first_seen: Timestamp;
  last_seen: Timestamp;
  event_count: Counter;
  first_release: string | null;
  last_release: string | null;
  resolved_in_release: string | null;
  resolved_at: Timestamp | null;
  ignored_until: Json<IgnoreCondition> | null;
  regressed_at: Timestamp | null;
  assignee_id: BigIntRef | null;
}

export interface IssueFingerprintsTable {
  project_id: BigIntRef;
  fingerprint: string;
  issue_id: BigIntRef;
  created_at: DefaultTimestamp;
}

export interface EventsTable {
  id: Generated<string>;
  project_id: BigIntRef;
  issue_id: BigIntRef;
  event_id: string;
  received_at: Timestamp;
  occurred_at: Timestamp;
  release: string | null;
  environment: string | null;
  level: IssueLevel;
  payload: Json;
}

export interface EventDedupeTable {
  project_id: BigIntRef;
  event_id: string;
  received_at: DefaultTimestamp;
}

export interface IssueCountsHourlyTable {
  issue_id: BigIntRef;
  hour: Timestamp;
  count: number;
}

export interface IssueTagValuesTable {
  issue_id: BigIntRef;
  key: string;
  value: string;
  count: Counter;
  last_seen: Timestamp;
}

export interface JobsTable {
  id: Generated<string>;
  queue: ColumnType<string, string | undefined, string>;
  kind: string;
  payload: Json;
  run_after: DefaultTimestamp;
  attempts: ColumnType<number, number | undefined, number>;
  max_attempts: ColumnType<number, number | undefined, number>;
  locked_until: Timestamp | null;
  locked_by: string | null;
  last_error: string | null;
  dead_at: Timestamp | null;
  created_at: DefaultTimestamp;
}

export interface UsersTable {
  id: Id;
  email: string;
  name: string;
  password_hash: string;
  is_admin: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: DefaultTimestamp;
  disabled_at: Timestamp | null;
}

export interface SessionsTable {
  id_hash: Buffer;
  user_id: BigIntRef;
  created_at: DefaultTimestamp;
  last_seen_at: DefaultTimestamp;
  expires_at: Timestamp;
}

export type MemberRole = 'owner' | 'member';

export interface ProjectMembersTable {
  project_id: BigIntRef;
  user_id: BigIntRef;
  role: MemberRole;
  created_at: DefaultTimestamp;
}

export interface AuditLogTable {
  id: Id;
  user_id: BigIntRef | null;
  project_id: BigIntRef | null;
  action: string;
  target: string | null;
  details: ColumnType<Record<string, unknown>, string | undefined, string>;
  created_at: DefaultTimestamp;
}

export interface ReleasesTable {
  id: Id;
  project_id: BigIntRef;
  version: string;
  created_at: DefaultTimestamp;
}

export type AlertTrigger = 'new_issue' | 'regression' | 'spike';
export type AlertKind = AlertTrigger | 'test';

export interface AlertConditions {
  /** Only events of this environment. */
  environment?: string;
  /** Only issues/events at this level or above. */
  minLevel?: IssueLevel;
  /** Spike rules: ≥ count events in windowMinutes and ≥ factor × the 24 h average rate. */
  spike?: { count: number; windowMinutes: number; factor: number };
}

export type AlertAction = { type: 'webhook'; url: string } | { type: 'file'; file: string };

export interface AlertRulesTable {
  id: Id;
  project_id: BigIntRef;
  name: string;
  trigger: AlertTrigger;
  conditions: Json<AlertConditions>;
  action: Json<AlertAction>;
  secret: string | null;
  throttle_minutes: ColumnType<number, number | undefined, number>;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: DefaultTimestamp;
  created_by: BigIntRef | null;
}

export type DeliveryState = 'pending' | 'sent' | 'failed';

export interface AlertOutboxTable {
  id: Id;
  project_id: BigIntRef;
  rule_id: BigIntRef;
  issue_id: BigIntRef | null;
  kind: AlertKind;
  payload: Json;
  state: ColumnType<DeliveryState, DeliveryState | undefined, DeliveryState>;
  attempts: ColumnType<number, number | undefined, number>;
  next_attempt_at: DefaultTimestamp;
  locked_until: Timestamp | null;
  last_error: string | null;
  created_at: DefaultTimestamp;
  sent_at: Timestamp | null;
}

export interface AlertThrottleTable {
  rule_id: BigIntRef;
  issue_id: BigIntRef;
  last_fired_at: Timestamp;
}

export interface SourcemapsTable {
  id: Id;
  release_id: BigIntRef;
  artifact_name: string;
  content: Buffer;
  size: number;
  uploaded_at: DefaultTimestamp;
}

export interface Database {
  faro_meta: FaroMetaTable;
  projects: ProjectsTable;
  project_keys: ProjectKeysTable;
  api_tokens: ApiTokensTable;
  issues: IssuesTable;
  issue_fingerprints: IssueFingerprintsTable;
  events: EventsTable;
  event_dedupe: EventDedupeTable;
  issue_counts_hourly: IssueCountsHourlyTable;
  issue_tag_values: IssueTagValuesTable;
  jobs: JobsTable;
  users: UsersTable;
  sessions: SessionsTable;
  project_members: ProjectMembersTable;
  audit_log: AuditLogTable;
  releases: ReleasesTable;
  sourcemaps: SourcemapsTable;
  alert_rules: AlertRulesTable;
  alert_outbox: AlertOutboxTable;
  alert_throttle: AlertThrottleTable;
}
