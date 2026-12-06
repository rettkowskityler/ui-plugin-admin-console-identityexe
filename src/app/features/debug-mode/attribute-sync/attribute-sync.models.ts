export interface SourceOption {
  id: string;
  name: string;
  type: string;
  description: string;
  cloudExternalId?: string;
}

export interface SyncAttributeMapping {
  name: string;
  displayName: string;
  target: string;
  enabled: boolean;
}

export interface SourceSyncPreview {
  source: SourceOption;
  mappings: SyncAttributeMapping[];
  totalAccounts: number;
  totalIdentities: number;
  configError?: string;
}

export interface RawSyncAccount {
  id: string;
  name: string;
  nativeIdentity: string;
  identityId?: string | null;
  disabled?: boolean;
  locked?: boolean;
  uncorrelated?: boolean;
  attributes?: Record<string, unknown>;
}

export interface RawSyncIdentity {
  id: string;
  name: string;
  identityState?: string;
  attributes?: Record<string, unknown>;
}

export interface AttributeSyncRow {
  rowId: string;
  identityId: string | null;
  identityName: string;
  identityState: string;
  lifecycleState: string;
  accountId: string;
  accountName: string;
  accountNativeId: string;
  accountDisabled: boolean;
  accountLocked: boolean;
  idAttrName: string;
  idAttrDisplayName: string;
  acctAttrName: string;
  syncEnabled: boolean;
  identityValue: string;
  accountValue: string;
  inSync: boolean;
  willSync: boolean;
  isUncorrelated: boolean;
  isInactiveLongTerm: boolean;
  syncEligible: boolean;
}

export interface AttributeBreakdownStat {
  idAttrName: string;
  idAttrDisplayName: string;
  acctAttrName: string;
  syncEnabled: boolean;
  total: number;
  inSyncCount: number;
  outOfSyncCount: number;
  willSyncCount: number;
  eligibleTotal: number;
  eligibleInSyncCount: number;
  eligibleOutOfSyncCount: number;
  excludedCount: number;
  syncRatePct: number;
}

export interface ReportSummary {
  totalAccounts: number;
  correlatedAccounts: number;
  uncorrelatedAccounts: number;
  disabledAccounts: number;
  lockedAccounts: number;
  inactiveLongTermAccounts: number;
  totalChecks: number;
  enabledChecks: number;
  eligibleEnabledChecks: number;
  eligibleEnabledInSyncCount: number;
  excludedEnabledChecks: number;
  inSyncCount: number;
  outOfSyncAllCount: number;
  outOfSyncEnabledCount: number;
  willSyncCount: number;
  outOfSyncDisabledCount: number;
  inSyncRatePct: number;
}

export type ReportPhase =
  | 'idle'
  | 'fetching-accounts'
  | 'fetching-identities'
  | 'fetching-both'
  | 'complete'
  | 'cancelled'
  | 'error';

export interface ReportProgress {
  running: boolean;
  phase: ReportPhase;
  message: string;
  completedTasks: number;
  totalTasks: number;
  accountsFetched: number;
  accountsTarget: number;
  identitiesFetched: number;
  identitiesTarget: number;
  retries429: number;
  failedTasks: number;
  durationMs: number;
  generatedAt: string | null;
  errorMessage?: string;
}

export interface SyncActionResult {
  success: boolean;
  message: string;
}

export type FullExportPhase =
  | 'idle'
  | 'fetching-identities'
  | 'streaming-accounts'
  | 'complete'
  | 'cancelled'
  | 'error';

export interface FullExportProgress {
  running: boolean;
  phase: FullExportPhase;
  message: string;
  identitiesFetched: number;
  identitiesTarget: number;
  accountsFetched: number;
  accountsTarget: number;
  rowsWritten: number;
  willSyncCount: number;
  outOfSyncEnabledCount: number;
  retries429: number;
  failedPages: number;
  durationMs: number;
  filename: string | null;
  errorMessage?: string;
}

export interface BulkSyncTarget {
  identityId: string;
  identityName: string;
  identityState: string;
  lifecycleState: string;
  accountName: string;
  accountDisabled: boolean;
  filteredRowCount: number;
  mismatchEnabledCount: number;
}

export interface BulkSyncItemResult {
  target: BulkSyncTarget;
  status: 'pending' | 'running' | 'success' | 'failed';
  message?: string;
}

export interface BulkSyncProgress {
  running: boolean;
  phase: 'idle' | 'running' | 'complete' | 'cancelled';
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  retries429: number;
  durationMs: number;
  results: BulkSyncItemResult[];
}
