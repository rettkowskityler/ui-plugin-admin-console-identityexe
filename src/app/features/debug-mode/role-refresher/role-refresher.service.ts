import { computed, inject, Injectable, signal } from '@angular/core';
import { ApiLogService, PluginApiError, SailpointPluginService } from '@core';
import { parseCriteriaTree } from './criteria-tree-parser';
import {
  accountMatchesCondition,
  buildAccountFilters,
  buildEntitlementAccessClause,
  buildIdentityEsQuery,
  combineEsClauses,
} from './leaf-resolver';
import {
  CriteriaTreeNode,
  IdentityRef,
  LeafCondition,
  RoleMembership,
} from './role-membership.types';
import {
  ChangeType,
  EvaluatedIdentity,
  ProcessIdentitiesResponse,
  RoleEvaluationProgress,
  RoleOption,
  RoleRefreshDispatchResult,
  RoleRefresherSummary,
} from './role-refresher.models';

const MAX_429_RETRIES = 5;
const ACCOUNT_PAGE_LIMIT = 250;
const SEARCH_CURSOR_LIMIT = 1000;
const HYDRATE_BATCH_SIZE = 50;
const PROCESS_BATCH_SIZE = 250;

const INITIAL_PROGRESS: RoleEvaluationProgress = {
  running: false,
  phase: 'idle',
  message: '',
  completedTasks: 0,
  totalTasks: 0,
  retries429: 0,
  startedAt: null,
  elapsedMs: 0,
};

interface RawSource {
  id: string;
  name: string;
}

interface RawRole {
  id: string;
  name: string;
  description?: string | null;
  enabled?: boolean;
  membership?: RoleMembership | null;
  owner?: { id?: string; name?: string } | null;
  accessProfiles?: unknown[] | null;
  entitlements?: unknown[] | null;
}

interface RawAssignedIdentity {
  id: string;
  name?: string | null;
  aliasName?: string | null;
  email?: string | null;
}

interface RawAccount {
  id?: string;
  identityId?: string | null;
  sourceId?: string;
  sourceName?: string;
  attributes?: Record<string, unknown> | null;
}

interface RawSearchIdentity {
  id: string;
  name?: string;
  alias?: string;
  email?: string;
  identityState?: string;
  attributes?: Record<string, unknown> | null;
  accounts?: Array<{
    source?: { id?: string; name?: string } | null;
    sourceId?: string;
    sourceName?: string;
  }> | null;
}

@Injectable({ providedIn: 'root' })
export class RoleRefresherService {
  private readonly plugin = inject(SailpointPluginService);
  private readonly apiLog = inject(ApiLogService);

  private evalAbort: AbortController | null = null;

  // Source & Role Catalog State
  readonly roles = signal<RoleOption[]>([]);
  readonly loadingRoles = signal<boolean>(false);
  readonly rolesError = signal<string>('');
  readonly sourcesMap = signal<Map<string, string>>(new Map());

  // Evaluation State
  readonly selectedRoleId = signal<string>('');
  readonly evaluatedRole = signal<RoleOption | null>(null);
  readonly evaluatedIdentities = signal<EvaluatedIdentity[]>([]);
  readonly resolverWarnings = signal<string[]>([]);
  readonly progress = signal<RoleEvaluationProgress>({ ...INITIAL_PROGRESS });
  readonly error = signal<string>('');
  readonly isProcessing = signal<boolean>(false);
  readonly lastProcessResult = signal<RoleRefreshDispatchResult | null>(null);

  // Derived KPI Summary
  readonly summary = computed<RoleRefresherSummary>(() => {
    const list = this.evaluatedIdentities();
    let gainCount = 0;
    let loseCount = 0;
    let retainedCount = 0;

    for (const item of list) {
      if (item.changeType === 'GAIN') gainCount++;
      else if (item.changeType === 'LOSE') loseCount++;
      else retainedCount++;
    }

    return {
      totalEvaluated: list.length,
      gainCount,
      loseCount,
      retainedCount,
      impactedCount: gainCount + loseCount,
      netChange: gainCount - loseCount,
    };
  });

  async loadInitialData(force = false): Promise<void> {
    if (!force && this.roles().length > 0) {
      return;
    }

    this.loadingRoles.set(true);
    this.rolesError.set('');

    try {
      const controller = new AbortController();

      // Fetch sources and roles concurrently using full pagination
      const [sources, rawRoles] = await Promise.all([
        this.fetchAllPaginated<RawSource>('/sources/v1', 250, 6, controller.signal),
        this.fetchAllPaginated<RawRole>('/roles/v1?sorters=name', 250, 6, controller.signal),
      ]);

      const sMap = new Map<string, string>();
      for (const s of sources) {
        if (s?.id && s?.name) {
          sMap.set(s.id, s.name);
        }
      }
      this.sourcesMap.set(sMap);

      const options: RoleOption[] = rawRoles
        .map((r) => this.mapRoleOption(r))
        .sort((a, b) => a.name.localeCompare(b.name));

      this.roles.set(options);

      this.apiLog.logEvent(
        'INFO',
        'RoleRefresher',
        `Loaded ${options.length} roles and ${sMap.size} sources`,
        { roles: options.length, sources: sMap.size }
      );
    } catch (err: unknown) {
      const msg = this.formatApiError(err) || 'Failed to load roles and sources.';
      this.rolesError.set(msg);
    } finally {
      this.loadingRoles.set(false);
    }
  }

  async evaluateRole(roleId: string, concurrency = 6): Promise<void> {
    if (!roleId) {
      this.selectedRoleId.set('');
      this.evaluatedRole.set(null);
      this.evaluatedIdentities.set([]);
      this.resolverWarnings.set([]);
      return;
    }

    this.evalAbort?.abort();
    const controller = new AbortController();
    this.evalAbort = controller;

    this.selectedRoleId.set(roleId);
    this.error.set('');
    this.resolverWarnings.set([]);
    this.lastProcessResult.set(null);

    const startTime = performance.now();
    const poolSize = Math.max(1, Math.min(12, Math.round(concurrency || 6)));

    this.progress.set({
      running: true,
      phase: 'fetching-role',
      message: 'Fetching latest role definition...',
      completedTasks: 0,
      totalTasks: 1,
      retries429: 0,
      startedAt: Date.now(),
      elapsedMs: 0,
    });

    try {
      // 1. Fetch fresh role details
      let role = this.roles().find((r) => r.id === roleId) ?? null;
      let freshMembership: RoleMembership | null = null;
      try {
        const freshRaw = await this.requestWith429Retry(
          () => this.plugin.get<RawRole>(`/roles/v1/${roleId}`, { signal: controller.signal }),
          controller.signal
        );
        if (freshRaw) {
          freshMembership = freshRaw.membership ?? null;
          const updated = this.mapRoleOption(freshRaw);
          this.roles.update((list) => list.map((r) => (r.id === roleId ? updated : r)));
          role = updated;
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        // Proceed with cached role option if fresh fetch fails transiently
      }

      if (!role) {
        throw new Error(`Role "${roleId}" was not found.`);
      }

      this.evaluatedRole.set(role);

      // 2. Fetch all currently assigned identities
      this.progress.update((p) => ({
        ...p,
        phase: 'fetching-assigned',
        message: `Loading currently assigned identities for "${role!.name}"...`,
        completedTasks: 0,
        totalTasks: 1,
      }));

      const assignedList = await this.fetchAllPaginated<RawAssignedIdentity>(
        `/roles/v1/${roleId}/assigned-identities`,
        250,
        poolSize,
        controller.signal,
        (completed, total) => {
          this.progress.update((p) => ({
            ...p,
            completedTasks: completed,
            totalTasks: Math.max(1, total),
          }));
        }
      );

      if (controller.signal.aborted) return;

      const assignedMap = new Map<string, RawAssignedIdentity>();
      const assignedIds = new Set<string>();
      for (const a of assignedList) {
        if (a?.id) {
          assignedIds.add(a.id);
          assignedMap.set(a.id, a);
        }
      }

      // 3. Resolve membership criteria (or IDENTITY_LIST)
      this.progress.update((p) => ({
        ...p,
        phase: 'resolving-criteria',
        message: 'Evaluating role membership criteria across identities and accounts...',
        completedTasks: 0,
        totalTasks: 1,
      }));

      const warnings: string[] = [];
      const staticIdentities =
        freshMembership?.identities && freshMembership.identities.length > 0
          ? freshMembership.identities
          : role.identities && role.identities.length > 0
          ? role.identities
          : assignedList.map((a) => ({ id: a.id, name: a.name, aliasName: a.aliasName }));

      const membership: RoleMembership = {
        type: (role.membershipType as RoleMembership['type']) || 'STANDARD',
        criteria: role.criteria ?? null,
        identities: staticIdentities,
      };

      const targetList = await this.resolveMembers(membership, warnings, poolSize, controller.signal);
      if (controller.signal.aborted) return;

      const targetIds = new Set<string>(targetList);
      this.resolverWarnings.set(warnings);

      const staticMetaMap = new Map<string, IdentityRef>();
      for (const ref of staticIdentities) {
        if (ref?.id) {
          staticMetaMap.set(ref.id, ref);
        }
      }

      // 4. Hydrate candidate identities (union of targetIds and assignedIds)
      const candidateIds = Array.from(new Set<string>([...targetIds, ...assignedIds]));
      const hydratedMap = new Map<string, RawSearchIdentity>();

      if (candidateIds.length > 0) {
        const batches: string[][] = [];
        for (let i = 0; i < candidateIds.length; i += HYDRATE_BATCH_SIZE) {
          batches.push(candidateIds.slice(i, i + HYDRATE_BATCH_SIZE));
        }

        this.progress.update((p) => ({
          ...p,
          phase: 'hydrating-identities',
          message: `Hydrating ${candidateIds.length.toLocaleString()} candidate identities...`,
          completedTasks: 0,
          totalTasks: batches.length,
        }));

        const tasks = batches.map((batch) => async () => {
          const query = `id:("${batch.map((id) => id.replace(/(["\\])/g, '\\$1')).join('" OR "')}")`;
          const hits = await this.requestWith429Retry(
            () =>
              this.plugin.post<RawSearchIdentity[]>(
                `/search/v1?limit=250`,
                {
                  indices: ['identities'],
                  query: { query },
                  queryResultFilter: {
                    includes: ['id', 'name', 'alias', 'email', 'identityState', 'attributes', 'accounts'],
                  },
                },
                { signal: controller.signal }
              ),
            controller.signal
          );

          if (Array.isArray(hits)) {
            for (const hit of hits) {
              if (hit?.id) {
                hydratedMap.set(hit.id, hit);
              }
            }
          }
        });

        await this.runWorkerPool(tasks, poolSize, controller.signal, () => {
          this.progress.update((p) => ({
            ...p,
            completedTasks: p.completedTasks + 1,
          }));
        });
      }

      if (controller.signal.aborted) return;

      // 5. Build diff results
      const sMap = this.sourcesMap();
      const isStaticList = membership.type === 'IDENTITY_LIST';
      const results: EvaluatedIdentity[] = [];

      for (const id of candidateIds) {
        const hydrated = hydratedMap.get(id);
        const assigned = assignedMap.get(id);
        const staticRef = staticMetaMap.get(id);

        const matchesCriteria = targetIds.has(id);
        const isCurrentlyAssigned = assignedIds.has(id);

        let changeType: ChangeType;
        if (matchesCriteria && !isCurrentlyAssigned) {
          changeType = 'GAIN';
        } else if (!matchesCriteria && isCurrentlyAssigned) {
          changeType = 'LOSE';
        } else {
          changeType = 'RETAINED';
        }

        const attrs = hydrated?.attributes ?? {};
        const name =
          hydrated?.name ||
          (typeof attrs['displayName'] === 'string' ? attrs['displayName'] : '') ||
          assigned?.name ||
          staticRef?.name ||
          'Unknown Identity';
        const alias = hydrated?.alias || assigned?.aliasName || staticRef?.aliasName || undefined;
        const email =
          hydrated?.email ||
          (typeof attrs['email'] === 'string' ? attrs['email'] : undefined) ||
          assigned?.email ||
          undefined;
        const department = this.pickStringAttr(attrs, ['department', 'dept']) || '-';
        const title = this.pickStringAttr(attrs, ['jobTitle', 'title']) || '-';
        const identityState = hydrated?.identityState || 'N/A';
        const lifecycleState =
          this.pickStringAttr(attrs, ['cloudLifecycleState']) || hydrated?.identityState || '-';

        const sourcesSet = new Set<string>();
        if (Array.isArray(hydrated?.accounts)) {
          for (const acc of hydrated.accounts) {
            const srcName =
              acc?.source?.name ||
              acc?.sourceName ||
              (acc?.source?.id ? sMap.get(acc.source.id) : undefined) ||
              (acc?.sourceId ? sMap.get(acc.sourceId) : undefined);
            if (srcName) sourcesSet.add(srcName);
          }
        }

        const reasons = isStaticList
          ? [
              matchesCriteria
                ? 'MATCH: Present in static identity list'
                : 'MISMATCH: Not present in static identity list',
            ]
          : [
              matchesCriteria
                ? 'MATCH: Matches role membership criteria'
                : 'MISMATCH: Does not match role membership criteria',
            ];

        results.push({
          id,
          name,
          alias,
          email,
          department,
          title,
          identityState,
          lifecycleState,
          sources: Array.from(sourcesSet).sort((a, b) => a.localeCompare(b)),
          matchesCriteria,
          isCurrentlyAssigned,
          changeType,
          reasons,
          selected: changeType === 'GAIN' || changeType === 'LOSE',
        });
      }

      // Sort: LOSE (deprovisioning risk) first, GAIN next, RETAINED last
      const order: Record<ChangeType, number> = { LOSE: 0, GAIN: 1, RETAINED: 2 };
      results.sort((a, b) => order[a.changeType] - order[b.changeType] || a.name.localeCompare(b.name));

      this.evaluatedIdentities.set(results);

      const elapsedMs = Math.round(performance.now() - startTime);
      const snap = this.summary();

      this.progress.update((p) => ({
        ...p,
        running: false,
        phase: 'complete',
        message: `Evaluated ${results.length.toLocaleString()} identities in ${(elapsedMs / 1000).toFixed(1)}s`,
        elapsedMs,
      }));

      this.apiLog.logEvent(
        'SUCCESS',
        'RoleRefresher',
        `Evaluated role "${role.name}"`,
        {
          roleId: role.id,
          gain: snap.gainCount,
          lose: snap.loseCount,
          retained: snap.retainedCount,
          warnings: warnings.length,
          retries429: this.progress().retries429,
          elapsedMs,
        }
      );
    } catch (err: unknown) {
      const elapsedMs = Math.round(performance.now() - startTime);
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.progress.update((p) => ({
          ...p,
          running: false,
          phase: 'cancelled',
          message: 'Role evaluation cancelled.',
          elapsedMs,
        }));
        return;
      }

      const msg = this.formatApiError(err) || 'Failed to evaluate role membership.';
      this.error.set(msg);
      this.progress.update((p) => ({
        ...p,
        running: false,
        phase: 'error',
        message: msg,
        elapsedMs,
      }));
    }
  }

  cancelEvaluation(): void {
    this.evalAbort?.abort();
    this.progress.update((p) => ({
      ...p,
      running: false,
      phase: 'cancelled',
      message: 'Role evaluation cancelled.',
    }));
  }

  toggleSelectAll(idsInView: Set<string>, checked: boolean): void {
    this.evaluatedIdentities.update((items) =>
      items.map((item) => (idsInView.has(item.id) ? { ...item, selected: checked } : item))
    );
  }

  toggleRowSelection(identityId: string): void {
    this.evaluatedIdentities.update((items) =>
      items.map((item) => (item.id === identityId ? { ...item, selected: !item.selected } : item))
    );
  }

  async processIdentities(identityIds: string[]): Promise<RoleRefreshDispatchResult> {
    const uniqueIds = Array.from(new Set(identityIds.filter((id) => typeof id === 'string' && id.trim().length > 0)));
    if (uniqueIds.length === 0) {
      throw new Error('No identities selected to refresh.');
    }

    this.isProcessing.set(true);
    this.error.set('');

    const batches: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += PROCESS_BATCH_SIZE) {
      batches.push(uniqueIds.slice(i, i + PROCESS_BATCH_SIZE));
    }

    const controller = new AbortController();
    const taskIds: string[] = [];

    try {
      for (const batch of batches) {
        const res = await this.requestWith429Retry(
          () =>
            this.plugin.post<ProcessIdentitiesResponse>(
              '/identities/v1/process',
              { identityIds: batch },
              { experimental: true, signal: controller.signal }
            ),
          controller.signal
        );
        taskIds.push(res?.id || 'Task Dispatched');
      }

      const roleName = this.evaluatedRole()?.name || 'Role';
      const result: RoleRefreshDispatchResult = {
        taskIds,
        count: uniqueIds.length,
        batches: batches.length,
        timestamp: new Date().toLocaleTimeString(),
        roleName,
      };
      this.lastProcessResult.set(result);

      this.apiLog.logEvent(
        'SUCCESS',
        'RoleRefresher',
        `Dispatched identity processing for ${uniqueIds.length} identity(ies) across ${batches.length} batch(es)`,
        { roleName, count: uniqueIds.length, taskIds }
      );

      return result;
    } catch (err: unknown) {
      const msg = this.formatApiError(err) || 'Failed to dispatch targeted identity refresh.';
      this.error.set(msg);
      throw new Error(msg);
    } finally {
      this.isProcessing.set(false);
    }
  }

  exportCsv(rows: EvaluatedIdentity[], scopeLabel: string): string {
    const roleName = this.evaluatedRole()?.name || 'Role';
    const safeRole = roleName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    const timestamp = this.formatFileTimestamp(new Date());
    const filename = `RoleRefresher_${safeRole || 'Role'}_${scopeLabel}_${timestamp}.csv`;

    const headers = [
      'Identity Name',
      'Alias',
      'Identity ID',
      'Email',
      'Department',
      'Title',
      'Identity State',
      'Lifecycle State',
      'Connected Sources',
      'Matches Criteria',
      'Currently Assigned',
      'Simulated Impact',
      'Evaluation Reason',
    ];

    const lines: string[] = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.name,
          r.alias ?? '',
          r.id,
          r.email ?? '',
          r.department,
          r.title,
          r.identityState,
          r.lifecycleState,
          r.sources.join('; '),
          r.matchesCriteria ? 'Yes' : 'No',
          r.isCurrentlyAssigned ? 'Yes' : 'No',
          r.changeType,
          r.reasons.join(' | '),
        ]
          .map((c) => this.csvCell(String(c)))
          .join(',')
      );
    }

    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    this.triggerBlobDownload(blob, filename);
    return filename;
  }

  exportJson(rows: EvaluatedIdentity[]): string {
    const role = this.evaluatedRole();
    const roleName = role?.name || 'Role';
    const safeRole = roleName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    const timestamp = this.formatFileTimestamp(new Date());
    const filename = `RoleRefresher_${safeRole || 'Role'}_${timestamp}.json`;

    const payload = {
      generatedAt: new Date().toISOString(),
      role: role
        ? {
            id: role.id,
            name: role.name,
            enabled: role.enabled,
            membershipType: role.membershipType,
            owner: role.owner,
            accessProfilesCount: role.accessProfilesCount,
            entitlementsCount: role.entitlementsCount,
          }
        : null,
      summary: this.summary(),
      warnings: this.resolverWarnings(),
      rows,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    this.triggerBlobDownload(blob, filename);
    return filename;
  }

  // -------------------------------------------------------------------------
  // Criteria Tree & Leaf Resolution (backed by SailpointPluginService)
  // -------------------------------------------------------------------------

  private async resolveMembers(
    membership: RoleMembership,
    warnings: string[],
    concurrency: number,
    signal: AbortSignal
  ): Promise<string[]> {
    if (membership.type === 'IDENTITY_LIST') {
      return dedupe((membership.identities ?? []).map((i) => i.id).filter(Boolean));
    }

    if (membership.type === 'STANDARD') {
      if (!membership.criteria) {
        warnings.push('Membership type is STANDARD but criteria is missing; no identities can be resolved.');
        return [];
      }
      const { tree } = parseCriteriaTree(membership.criteria, warnings);
      return this.resolveNode(tree, warnings, concurrency, signal);
    }

    warnings.push(`Unknown membership type "${membership.type}".`);
    return [];
  }

  private async resolveNode(
    node: CriteriaTreeNode,
    warnings: string[],
    concurrency: number,
    signal: AbortSignal
  ): Promise<string[]> {
    if (node.kind === 'leaf') {
      return this.resolveLeaf(node.condition, warnings, concurrency, signal);
    }

    const foldable: LeafCondition[] = [];
    const unfoldable: CriteriaTreeNode[] = [];
    for (const child of node.children) {
      if (
        child.kind === 'leaf' &&
        (child.condition.keyType === 'IDENTITY' || child.condition.keyType === 'ENTITLEMENT')
      ) {
        foldable.push(child.condition);
      } else {
        unfoldable.push(child);
      }
    }

    const promises: Array<Promise<string[]>> = [];
    if (foldable.length > 0) {
      promises.push(this.resolveFoldedLeaves(foldable, node.operation, warnings, signal));
    }
    for (const child of unfoldable) {
      promises.push(this.resolveNode(child, warnings, concurrency, signal));
    }

    if (promises.length === 0) {
      return [];
    }

    const idSets = await Promise.all(promises);
    return node.operation === 'AND' ? intersectAll(idSets) : unionAll(idSets);
  }

  private async resolveLeaf(
    condition: LeafCondition,
    warnings: string[],
    concurrency: number,
    signal: AbortSignal
  ): Promise<string[]> {
    switch (condition.keyType) {
      case 'IDENTITY':
      case 'ENTITLEMENT':
        return this.resolveFoldedLeaves([condition], 'AND', warnings, signal);
      case 'ACCOUNT':
        return this.resolveAccountLeaf(condition, warnings, concurrency, signal);
      default:
        warnings.push(`Leaf at path ${condition.path} has unknown keyType; resolving to an empty set.`);
        return [];
    }
  }

  private async resolveFoldedLeaves(
    conditions: LeafCondition[],
    operator: 'AND' | 'OR',
    warnings: string[],
    signal: AbortSignal
  ): Promise<string[]> {
    const clauses = conditions.map((condition) =>
      condition.keyType === 'ENTITLEMENT'
        ? buildEntitlementAccessClause(condition, warnings)
        : buildIdentityEsQuery(condition)
    );
    const query = combineEsClauses(clauses, operator);

    const matchedIds: string[] = [];
    let searchAfter: string[] | undefined = undefined;

    while (!signal.aborted) {
      const body: Record<string, unknown> = {
        indices: ['identities'],
        query: { query },
        sort: ['id'],
        queryResultFilter: { includes: ['id'] },
      };
      if (searchAfter) {
        body['searchAfter'] = searchAfter;
      }

      const hits = await this.requestWith429Retry(
        () =>
          this.plugin.post<Array<{ id?: string }>>(`/search/v1?limit=${SEARCH_CURSOR_LIMIT}`, body, {
            signal,
          }),
        signal
      );

      const items = Array.isArray(hits) ? hits : [];
      if (items.length === 0) {
        break;
      }

      for (const hit of items) {
        if (hit?.id) matchedIds.push(hit.id);
      }

      if (items.length < SEARCH_CURSOR_LIMIT) {
        break;
      }
      const lastId = items[items.length - 1]?.id;
      if (!lastId) break;
      searchAfter = [lastId];
    }

    return dedupe(matchedIds);
  }

  private async resolveAccountLeaf(
    condition: LeafCondition,
    warnings: string[],
    concurrency: number,
    signal: AbortSignal
  ): Promise<string[]> {
    const filters = buildAccountFilters(condition, warnings);
    const basePath = filters
      ? `/accounts/v1?filters=${encodeURIComponent(filters)}`
      : '/accounts/v1';

    const accounts = await this.fetchAllPaginated<RawAccount>(
      basePath,
      ACCOUNT_PAGE_LIMIT,
      concurrency,
      signal
    );

    const matchingIds: string[] = [];
    for (const acc of accounts) {
      if (acc.identityId && accountMatchesCondition(acc, condition)) {
        matchingIds.push(acc.identityId);
      }
    }
    return dedupe(matchingIds);
  }

  // -------------------------------------------------------------------------
  // Pagination, Worker Pool & 429 Retry Helpers
  // -------------------------------------------------------------------------

  private async fetchAllPaginated<T>(
    basePath: string,
    pageSize: number,
    concurrency: number,
    signal: AbortSignal,
    onProgress?: (completed: number, total: number) => void
  ): Promise<T[]> {
    const sep = basePath.includes('?') ? '&' : '?';
    const firstResp = await this.requestWith429Retry(
      () =>
        this.plugin.getWithResponse<T[]>(`${basePath}${sep}limit=${pageSize}&offset=0&count=true`, {
          signal,
        }),
      signal
    );

    const firstPage = Array.isArray(firstResp.data) ? firstResp.data : [];
    const totalCount = firstResp.totalCount ?? firstPage.length;

    const remainingOffsets: number[] = [];
    for (let offset = pageSize; offset < totalCount; offset += pageSize) {
      remainingOffsets.push(offset);
    }

    const totalPages = 1 + remainingOffsets.length;
    let completedPages = 1;
    onProgress?.(completedPages, totalPages);

    if (remainingOffsets.length === 0) {
      return firstPage;
    }

    const allItems: T[] = [...firstPage];
    const tasks = remainingOffsets.map((offset) => async () => {
      const page = await this.requestWith429Retry(
        () =>
          this.plugin.get<T[]>(`${basePath}${sep}limit=${pageSize}&offset=${offset}`, {
            signal,
          }),
        signal
      );
      if (Array.isArray(page)) {
        allItems.push(...page);
      }
    });

    await this.runWorkerPool(tasks, concurrency, signal, () => {
      completedPages++;
      onProgress?.(completedPages, totalPages);
    });

    return allItems;
  }

  private async runWorkerPool(
    tasks: Array<() => Promise<void>>,
    concurrency: number,
    signal: AbortSignal,
    onTaskComplete?: () => void
  ): Promise<void> {
    if (tasks.length === 0) return;

    let nextIndex = 0;
    const workerCount = Math.min(concurrency, tasks.length);

    const worker = async () => {
      while (!signal.aborted) {
        const idx = nextIndex++;
        if (idx >= tasks.length) break;

        try {
          await tasks[idx]();
        } finally {
          if (!signal.aborted) {
            onTaskComplete?.();
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  private async requestWith429Retry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    let attempt = 0;

    while (true) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      try {
        return await fn();
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        if (err instanceof PluginApiError && err.status === 429 && attempt < MAX_429_RETRIES) {
          const jitterMs = Math.floor(100 + Math.random() * 400);
          const waitMs = Math.pow(2, attempt) * 1000 + jitterMs;
          attempt++;
          this.progress.update((p) => ({
            ...p,
            retries429: p.retries429 + 1,
          }));
          await this.delay(waitMs, signal);
          continue;
        }
        throw err;
      }
    }
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private mapRoleOption(r: RawRole): RoleOption {
    return {
      id: r.id,
      name: r.name,
      description: r.description ?? null,
      enabled: r.enabled ?? true,
      membershipType: r.membership?.type || 'STANDARD',
      criteria: r.membership?.criteria ?? null,
      identities: r.membership?.identities ?? null,
      owner: r.owner ? { id: r.owner.id, name: r.owner.name } : undefined,
      accessProfilesCount: Array.isArray(r.accessProfiles) ? r.accessProfiles.length : 0,
      entitlementsCount: Array.isArray(r.entitlements) ? r.entitlements.length : 0,
    };
  }

  private pickStringAttr(attrs: Record<string, unknown>, keys: string[]): string {
    for (const k of keys) {
      const val = attrs[k];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
    return '';
  }

  private csvCell(value: string): string {
    const str = value ?? '';
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  private formatFileTimestamp(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
      d.getMinutes()
    )}${pad(d.getSeconds())}`;
  }

  private triggerBlobDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.style.display = 'none';
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  private formatApiError(err: unknown): string {
    if (err instanceof PluginApiError && err.body) {
      if (typeof err.body === 'object') {
        const body = err.body as Record<string, unknown>;
        if (Array.isArray(body['messages'])) {
          return body['messages'].map((m: any) => m.text || JSON.stringify(m)).join(' | ');
        }
        if (typeof body['detail'] === 'string') return body['detail'];
        if (typeof body['message'] === 'string') return body['message'];
        if (typeof body['error'] === 'string') return body['error'];
      }
      if (typeof err.body === 'string') return err.body;
    }
    if (err instanceof Error) return err.message;
    return '';
  }
}

function dedupe(ids: string[]): string[] {
  return Array.from(new Set(ids));
}

function intersectAll(idSets: string[][]): string[] {
  if (idSets.length === 0) return [];
  return idSets.reduce((acc, ids) => {
    const idSet = new Set(ids);
    return acc.filter((id) => idSet.has(id));
  });
}

function unionAll(idSets: string[][]): string[] {
  return dedupe(idSets.flat());
}
