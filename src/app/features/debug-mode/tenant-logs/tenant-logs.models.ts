export type TenantLogsTab =
  | 'audit'
  | 'saas'
  | 'cloud'
  | 'automation'
  | 'identity'
  | 'va-health'
  | 'unified';

export type AuditEventLens = 'all' | 'failed' | 'admin-config' | 'auth' | 'lifecycle';

export type UnifiedLogOrigin =
  | 'audit'
  | 'saas'
  | 'cloud'
  | 'automation'
  | 'identity'
  | 'va-health';

export interface SaaSLogSourceOption {
  id: string;
  name: string;
  type: string;
  clusterId?: string;
  clusterName?: string;
}

export interface SaaSLogQueryFilter {
  startTime: string;
  endTime?: string;
  component?: string;
  logLevels?: string[];
  targetID?: string;
  targetName?: string;
  requestID?: string;
  event?: string;
}

export interface SaaSLogEntry {
  id: string;
  tenantID: string;
  timestamp: string;
  level: string;
  event: string;
  component: string;
  targetID: string;
  targetName: string;
  sourceId: string;
  requestID: string;
  commandType: string;
  sourceName: string;
  displayMessage: string;
  eventStatus: string;
  eventSummary: string;
  identityName: string;
  raw: Record<string, unknown>;
}

export interface ClusterLogConfig {
  durationMinutes: number;
  rootLevel: 'INFO' | 'DEBUG' | 'TRACE' | 'WARN' | 'ERROR';
  logLevels?: Record<string, string>;
  expiration?: string;
}

export interface ManagedClusterInfo {
  id: string;
  name: string;
  description: string;
  operational: boolean;
  status: string;
  ccgVersion: string;
  clientType: string;
  clientIds: string[];
  logConfiguration: ClusterLogConfig | null;
}

export interface VaProcessInfo {
  name: string;
  version: string;
  status: string;
}

export interface ManagedVaClient {
  id: string;
  clusterId: string;
  ipAddress: string;
  status: string;
  version: string;
  name: string;
  hostname: string;
  ccgVersion: string;
  osVersion: string;
  lastSeen: string;
  sinceSeenMillis: number;
  healthStatus: string;
  healthErrors: string[];
  healthWarnings: string[];
  processes: VaProcessInfo[];
}

export interface CloudActivityEntry {
  id: string;
  kind: 'task' | 'activity' | 'access-request';
  timestamp: string;
  timestampMs: number;
  level: 'ERROR' | 'WARN' | 'INFO';
  status: string;
  type: string;
  sourceId: string;
  sourceName: string;
  clusterId: string;
  clusterName: string;
  requestId: string;
  identityName: string;
  summary: string;
  messages: string[];
  raw: Record<string, unknown>;
}

export interface AuditEventLogEntry {
  id: string;
  timestamp: string;
  timestampMs: number;
  level: 'ERROR' | 'WARN' | 'INFO';
  status: string;
  type: string;
  action: string;
  operation: string;
  technicalName: string;
  name: string;
  actorName: string;
  targetName: string;
  stack: string;
  trackingNumber: string;
  sourceId: string;
  summary: string;
  raw: Record<string, unknown>;
}

export interface WorkflowSummaryOption {
  id: string;
  name: string;
  enabled: boolean;
  triggerType: string;
  executionCount: number;
  failureCount: number;
  modified: string;
}

export interface WorkflowStepTraceEntry {
  index: number;
  type: string;
  timestamp: string;
  stepName: string;
  displayName: string;
  status: 'ERROR' | 'INFO' | 'SUCCESS';
  summary: string;
  raw: Record<string, unknown>;
}

export interface AutomationLogEntry {
  id: string;
  kind: 'workflow' | 'trigger';
  timestamp: string;
  timestampMs: number;
  level: 'ERROR' | 'WARN' | 'INFO';
  status: string;
  name: string;
  workflowId: string;
  executionId: string;
  triggerType: string;
  durationMs: number;
  requestId: string;
  summary: string;
  raw: Record<string, unknown>;
}

export interface IdentityPickerOption {
  id: string;
  name: string;
  alias: string;
  email: string;
  lifecycleState: string;
}

export interface IdentityHistoryEventEntry {
  id: string;
  identityId: string;
  identityName: string;
  timestamp: string;
  timestampMs: number;
  level: 'ERROR' | 'WARN' | 'INFO';
  eventType: string;
  accessItemType: string;
  displayName: string;
  sourceName: string;
  attribute: string;
  value: string;
  summary: string;
  raw: Record<string, unknown>;
}

export interface VaHealthLogEntry {
  id: string;
  timestamp: string;
  timestampMs: number;
  level: 'ERROR' | 'WARN' | 'INFO';
  category: 'status' | 'process' | 'indicator' | 'change';
  clusterId: string;
  clusterName: string;
  vaId: string;
  vaIp: string;
  component: string;
  status: string;
  summary: string;
  raw: Record<string, unknown>;
}

export interface UnifiedLogEntry {
  id: string;
  origin: UnifiedLogOrigin;
  timestamp: string;
  timestampMs: number;
  level: string;
  clusterName: string;
  vaHost: string;
  sourceName: string;
  eventOrLogger: string;
  requestId: string;
  message: string;
  stackTrace: string;
  raw: Record<string, unknown>;
}
