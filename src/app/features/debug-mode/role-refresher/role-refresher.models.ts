import { IdentityRef, RawCriteriaNode } from './role-membership.types';

export interface RoleOption {
  id: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  membershipType: 'STANDARD' | 'IDENTITY_LIST' | string;
  criteria?: RawCriteriaNode | null;
  identities?: IdentityRef[] | null;
  owner?: { id?: string; name?: string };
  accessProfilesCount: number;
  entitlementsCount: number;
}

export type ChangeType = 'GAIN' | 'LOSE' | 'RETAINED';

export interface EvaluatedIdentity {
  id: string;
  name: string;
  alias?: string;
  email?: string;
  department: string;
  title: string;
  identityState: string;
  lifecycleState: string;
  sources: string[];
  matchesCriteria: boolean;
  isCurrentlyAssigned: boolean;
  changeType: ChangeType;
  reasons: string[];
  selected: boolean;
}

export type RoleEvaluationPhase =
  | 'idle'
  | 'fetching-role'
  | 'fetching-assigned'
  | 'resolving-criteria'
  | 'hydrating-identities'
  | 'complete'
  | 'cancelled'
  | 'error';

export interface RoleEvaluationProgress {
  running: boolean;
  phase: RoleEvaluationPhase;
  message: string;
  completedTasks: number;
  totalTasks: number;
  retries429: number;
  startedAt: number | null;
  elapsedMs: number;
}

export interface RoleRefreshDispatchResult {
  taskIds: string[];
  count: number;
  batches: number;
  timestamp: string;
  roleName: string;
}

export interface RoleRefresherSummary {
  totalEvaluated: number;
  gainCount: number;
  loseCount: number;
  retainedCount: number;
  impactedCount: number;
  netChange: number;
}

export interface ProcessIdentitiesResponse {
  type?: string;
  id?: string;
  name?: string | null;
}
