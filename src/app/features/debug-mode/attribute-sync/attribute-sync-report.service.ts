import { computed, inject, Injectable, signal } from '@angular/core';
import { ApiLogService, PluginApiError, SailpointPluginService } from '@core';
import {
  AttributeBreakdownStat,
  AttributeSyncRow,
  BulkSyncItemResult,
  BulkSyncProgress,
  BulkSyncTarget,
  FullExportProgress,
  RawSyncAccount,
  RawSyncIdentity,
  ReportProgress,
  ReportSummary,
  SourceOption,
  SourceSyncPreview,
  SyncActionResult,
  SyncAttributeMapping,
} from './attribute-sync.models';

const PAGE_LIMIT = 250;
const SEARCH_CURSOR_LIMIT = 1000;
const IDENTITY_BATCH_SIZE = 150;
const MAX_429_RETRIES = 5;

const INITIAL_PROGRESS: ReportProgress = {
  running: false,
  phase: 'idle',
  message: '',
  completedTasks: 0,
  totalTasks: 0,
  accountsFetched: 0,
  accountsTarget: 0,
  identitiesFetched: 0,
  identitiesTarget: 0,
  retries429: 0,
  failedTasks: 0,
  durationMs: 0,
  generatedAt: null,
};

const INITIAL_FULL_EXPORT_PROGRESS: FullExportProgress = {
  running: false,
  phase: 'idle',
  message: '',
  identitiesFetched: 0,
  identitiesTarget: 0,
  accountsFetched: 0,
  accountsTarget: 0,
  rowsWritten: 0,
  willSyncCount: 0,
  outOfSyncEnabledCount: 0,
  retries429: 0,
  failedPages: 0,
  durationMs: 0,
  filename: null,
};

const INITIAL_BULK_SYNC_PROGRESS: BulkSyncProgress = {
  running: false,
  phase: 'idle',
  total: 0,
  completed: 0,
  succeeded: 0,
  failed: 0,
  retries429: 0,
  durationMs: 0,
  results: [],
};

const CSV_HEADERS = [
  'Identity Name',
  'Identity State',
  'Lifecycle State',
  'Account Name',
  'Account NativeID',
  'Account Disabled',
  'Account Locked',
  'Config: ID Attr',
  'Config: Acct Attr',
  'Sync Enabled',
  'Identity Value',
  'Account Value',
  'In Sync?',
  'Will Sync?',
  'Sync Eligible?',
];

@Injectable({ providedIn: 'root' })
export class AttributeSyncReportService {
  private readonly plugin = inject(SailpointPluginService);
  private readonly apiLog = inject(ApiLogService);

  private previewAbort: AbortController | null = null;
  private reportAbort: AbortController | null = null;
  private fullExportAbort: AbortController | null = null;
  private bulkSyncAbort: AbortController | null = null;

  // Source Catalog State
  readonly sources = signal<SourceOption[]>([]);
  readonly loadingSources = signal<boolean>(false);
  readonly sourcesError = signal<string | null>(null);

  // Selected Source Preview State
  readonly selectedSourceId = signal<string>('');
  readonly preview = signal<SourceSyncPreview | null>(null);
  readonly loadingPreview = signal<boolean>(false);
  readonly previewError = signal<string | null>(null);

  // Execution Progress
  readonly progress = signal<ReportProgress>({ ...INITIAL_PROGRESS });
  readonly fullExportProgress = signal<FullExportProgress>({ ...INITIAL_FULL_EXPORT_PROGRESS });
  readonly lastFullExportFile = signal<{ blob: Blob; filename: string } | null>(null);
  readonly bulkSyncProgress = signal<BulkSyncProgress>({ ...INITIAL_BULK_SYNC_PROGRESS });

  // Raw Dataset (retained across view switches)
  readonly reportSource = signal<SourceOption | null>(null);
  readonly activeMappings = signal<SyncAttributeMapping[]>([]);
  readonly rawAccounts = signal<RawSyncAccount[]>([]);
  readonly rawIdentities = signal<RawSyncIdentity[]>([]);

  // Reactive Comparison Modes
  readonly caseInsensitive = signal<boolean>(false);
  readonly trimWhitespace = signal<boolean>(false);

  // Correlated Identity Lookup
  private readonly identityMap = computed<Map<string, RawSyncIdentity>>(() => {
    const map = new Map<string, RawSyncIdentity>();
    for (const idObj of this.rawIdentities()) {
      if (idObj.id) {
        map.set(idObj.id, idObj);
      }
    }
    return map;
  });

  // Evaluated Report Rows (re-evaluated immediately when comparison toggles change)
  readonly rows = computed<AttributeSyncRow[]>(() => {
    const accounts = this.rawAccounts();
    const mappings = this.activeMappings();
    if (accounts.length === 0 || mappings.length === 0) {
      return [];
    }

    const idMap = this.identityMap();
    const ci = this.caseInsensitive();
    const trim = this.trimWhitespace();
    const out: AttributeSyncRow[] = [];

    for (const acct of accounts) {
      const identityId = acct.identityId || null;
      const linked = identityId ? idMap.get(identityId) : undefined;
      const isUncorrelated = !linked;
      const identityName = linked?.name || (identityId ? identityId : 'Uncorrelated');
      const identityState = this.resolveIdentityState(linked);
      const lifecycleState = this.resolveLifecycleState(linked);
      const accountDisabled = Boolean(acct.disabled);
      const accountLocked = Boolean(acct.locked);
      const isInactiveLongTerm = identityState.toUpperCase() === 'INACTIVE_LONG_TERM';
      const syncEligible = !isUncorrelated && !isInactiveLongTerm;

      for (const mapping of mappings) {
        const rawAcctVal = acct.attributes ? acct.attributes[mapping.target] : undefined;
        const rawIdVal = linked?.attributes ? linked.attributes[mapping.name] : undefined;

        const identityValue = this.formatValue(rawIdVal);
        const accountValue = this.formatValue(rawAcctVal);

        let left = identityValue;
        let right = accountValue;
        if (trim) {
          left = left.trim();
          right = right.trim();
        }
        if (ci) {
          left = left.toLowerCase();
          right = right.toLowerCase();
        }

        const inSync = left === right;
        const willSync = !inSync && mapping.enabled && syncEligible;

        out.push({
          rowId: `${acct.id}::${mapping.name}::${mapping.target}`,
          identityId,
          identityName,
          identityState,
          lifecycleState,
          accountId: acct.id,
          accountName: acct.name || acct.nativeIdentity || acct.id,
          accountNativeId: acct.nativeIdentity || '',
          accountDisabled,
          accountLocked,
          idAttrName: mapping.name,
          idAttrDisplayName: mapping.displayName || mapping.name,
          acctAttrName: mapping.target,
          syncEnabled: mapping.enabled,
          identityValue,
          accountValue,
          inSync,
          willSync,
          isUncorrelated,
          isInactiveLongTerm,
          syncEligible,
        });
      }
    }

    return out;
  });

  // Per-Attribute Breakdown Cards
  readonly attributeBreakdown = computed<AttributeBreakdownStat[]>(() => {
    const mappings = this.activeMappings();
    const allRows = this.rows();
    if (mappings.length === 0 || allRows.length === 0) {
      return [];
    }

    const statsMap = new Map<string, AttributeBreakdownStat>();
    for (const m of mappings) {
      const key = `${m.name}::${m.target}`;
      statsMap.set(key, {
        idAttrName: m.name,
        idAttrDisplayName: m.displayName || m.name,
        acctAttrName: m.target,
        syncEnabled: m.enabled,
        total: 0,
        inSyncCount: 0,
        outOfSyncCount: 0,
        willSyncCount: 0,
        eligibleTotal: 0,
        eligibleInSyncCount: 0,
        eligibleOutOfSyncCount: 0,
        excludedCount: 0,
        syncRatePct: 100,
      });
    }

    for (const row of allRows) {
      const key = `${row.idAttrName}::${row.acctAttrName}`;
      const stat = statsMap.get(key);
      if (!stat) continue;
      stat.total++;
      if (row.inSync) {
        stat.inSyncCount++;
      } else {
        stat.outOfSyncCount++;
      }
      if (row.willSync) {
        stat.willSyncCount++;
      }
      if (row.syncEligible) {
        stat.eligibleTotal++;
        if (row.inSync) {
          stat.eligibleInSyncCount++;
        } else {
          stat.eligibleOutOfSyncCount++;
        }
      } else {
        stat.excludedCount++;
      }
    }

    const result: AttributeBreakdownStat[] = [];
    for (const stat of statsMap.values()) {
      stat.syncRatePct =
        stat.eligibleTotal > 0
          ? Math.round((stat.eligibleInSyncCount / stat.eligibleTotal) * 1000) / 10
          : 100;
      result.push(stat);
    }
    return result;
  });

  // Aggregate Report KPIs
  readonly summary = computed<ReportSummary>(() => {
    const accounts = this.rawAccounts();
    const idMap = this.identityMap();
    const allRows = this.rows();

    let correlatedAccounts = 0;
    let uncorrelatedAccounts = 0;
    let disabledAccounts = 0;
    let lockedAccounts = 0;
    let inactiveLongTermAccounts = 0;

    for (const acct of accounts) {
      const linked = acct.identityId ? idMap.get(acct.identityId) : undefined;
      if (linked) {
        correlatedAccounts++;
        if (this.resolveIdentityState(linked).toUpperCase() === 'INACTIVE_LONG_TERM') {
          inactiveLongTermAccounts++;
        }
      } else {
        uncorrelatedAccounts++;
      }
      if (acct.disabled) disabledAccounts++;
      if (acct.locked) lockedAccounts++;
    }

    let enabledChecks = 0;
    let eligibleEnabledChecks = 0;
    let eligibleEnabledInSyncCount = 0;
    let excludedEnabledChecks = 0;
    let inSyncCount = 0;
    let outOfSyncAllCount = 0;
    let outOfSyncEnabledCount = 0;
    let willSyncCount = 0;
    let outOfSyncDisabledCount = 0;

    for (const r of allRows) {
      if (r.syncEnabled) {
        enabledChecks++;
        if (r.syncEligible) {
          eligibleEnabledChecks++;
          if (r.inSync) {
            eligibleEnabledInSyncCount++;
          }
        } else {
          excludedEnabledChecks++;
        }
      }
      if (r.inSync) {
        inSyncCount++;
      } else {
        outOfSyncAllCount++;
        if (r.syncEnabled) {
          outOfSyncEnabledCount++;
        } else {
          outOfSyncDisabledCount++;
        }
      }
      if (r.willSync) {
        willSyncCount++;
      }
    }

    const totalChecks = allRows.length;
    const inSyncRatePct =
      eligibleEnabledChecks > 0
        ? Math.round((eligibleEnabledInSyncCount / eligibleEnabledChecks) * 1000) / 10
        : 100;

    return {
      totalAccounts: accounts.length,
      correlatedAccounts,
      uncorrelatedAccounts,
      disabledAccounts,
      lockedAccounts,
      inactiveLongTermAccounts,
      totalChecks,
      enabledChecks,
      eligibleEnabledChecks,
      eligibleEnabledInSyncCount,
      excludedEnabledChecks,
      inSyncCount,
      outOfSyncAllCount,
      outOfSyncEnabledCount,
      willSyncCount,
      outOfSyncDisabledCount,
      inSyncRatePct,
    };
  });

  async loadSources(force = false): Promise<void> {
    if (!force && this.sources().length > 0) {
      return;
    }

    this.loadingSources.set(true);
    this.sourcesError.set(null);

    try {
      const collected: SourceOption[] = [];
      let offset = 0;

      while (true) {
        const batch = await this.plugin.get<any[]>(
          `/sources/v1?limit=${PAGE_LIMIT}&offset=${offset}&sorters=name`
        );
        const list = Array.isArray(batch) ? batch : [];
        for (const s of list) {
          collected.push({
            id: String(s.id || ''),
            name: String(s.name || s.id || 'Unnamed Source'),
            type: String(s.type || ''),
            description: String(s.description || ''),
            cloudExternalId: s.connectorAttributes?.cloudExternalId
              ? String(s.connectorAttributes.cloudExternalId)
              : undefined,
          });
        }
        if (list.length < PAGE_LIMIT) {
          break;
        }
        offset += PAGE_LIMIT;
      }

      collected.sort((a, b) => a.name.localeCompare(b.name));
      this.sources.set(collected);
    } catch (err: unknown) {
      this.sourcesError.set(this.formatApiError(err) || 'Failed to load sources from tenant.');
    } finally {
      this.loadingSources.set(false);
    }
  }

  async previewSource(sourceId: string): Promise<void> {
    this.selectedSourceId.set(sourceId);
    this.previewAbort?.abort();

    if (!sourceId) {
      this.preview.set(null);
      this.previewError.set(null);
      return;
    }

    const source = this.sources().find((s) => s.id === sourceId) || {
      id: sourceId,
      name: sourceId,
      type: '',
      description: '',
    };

    const controller = new AbortController();
    this.previewAbort = controller;
    this.loadingPreview.set(true);
    this.previewError.set(null);

    try {
      const encodedFilter = encodeURIComponent(`sourceId eq "${sourceId}"`);

      const [configResult, accountsCountRes, identitiesCountRes] = await Promise.all([
        this.plugin
          .get<any>(`/sources/v1/${encodeURIComponent(sourceId)}/attribute-sync-config`, {
            experimental: true,
            signal: controller.signal,
          })
          .then((data) => ({ ok: true as const, data }))
          .catch((err: unknown) => {
            if (err instanceof DOMException && err.name === 'AbortError') throw err;
            return { ok: false as const, error: this.formatApiError(err) };
          }),
        this.plugin.getWithResponse<unknown[]>(
          `/accounts/v1?filters=${encodedFilter}&count=true&limit=1`,
          { signal: controller.signal }
        ),
        this.plugin.postWithResponse<unknown[]>(
          '/search/v1?count=true&limit=1',
          {
            indices: ['identities'],
            query: { query: `@accounts(source.id:"${sourceId}")` },
          },
          { signal: controller.signal }
        ),
      ]);

      if (controller.signal.aborted) return;

      let mappings: SyncAttributeMapping[] = [];
      let configError: string | undefined;

      if (configResult.ok) {
        const rawAttrs = Array.isArray(configResult.data?.attributes)
          ? configResult.data.attributes
          : [];
        mappings = rawAttrs.map((a: any) => ({
          name: String(a.name || ''),
          displayName: String(a.displayName || a.name || ''),
          target: String(a.target || a.name || ''),
          enabled: Boolean(a.enabled),
        }));
        if (mappings.length === 0) {
          configError = 'No attributes are configured in Attribute Sync Config for this source.';
        }
      } else {
        configError =
          configResult.error ||
          'Attribute Sync Config could not be loaded (ensure this source supports attribute sync).';
      }

      const totalAccounts =
        accountsCountRes.totalCount ?? (Array.isArray(accountsCountRes.data) ? accountsCountRes.data.length : 0);
      const totalIdentities =
        identitiesCountRes.totalCount ??
        (Array.isArray(identitiesCountRes.data) ? identitiesCountRes.data.length : 0);

      this.preview.set({
        source,
        mappings,
        totalAccounts,
        totalIdentities,
        configError,
      });
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      this.previewError.set(this.formatApiError(err) || 'Failed to preview source attribute sync metadata.');
      this.preview.set(null);
    } finally {
      if (this.previewAbort === controller) {
        this.loadingPreview.set(false);
      }
    }
  }

  async runReport(maxAccounts: number | null, concurrency: number): Promise<void> {
    const currentPreview = this.preview();
    if (!currentPreview || currentPreview.mappings.length === 0) {
      return;
    }

    this.reportAbort?.abort();
    const controller = new AbortController();
    this.reportAbort = controller;

    const startTime = performance.now();
    const source = currentPreview.source;
    const mappings = currentPreview.mappings;
    const totalSourceAccounts = currentPreview.totalAccounts;
    const targetAccounts =
      maxAccounts !== null && maxAccounts > 0
        ? Math.min(maxAccounts, totalSourceAccounts)
        : totalSourceAccounts;
    const isCapped = maxAccounts !== null && maxAccounts > 0 && maxAccounts < totalSourceAccounts;
    const poolSize = Math.max(1, Math.min(20, Math.round(concurrency || 8)));

    const accountOffsets: number[] = [];
    for (let offset = 0; offset < targetAccounts; offset += PAGE_LIMIT) {
      accountOffsets.push(offset);
    }

    const identityOffsets: number[] = [];
    const useCursorSearch = !isCapped && currentPreview.totalIdentities > 10000;
    const estimatedIdentityPages = isCapped
      ? Math.max(1, Math.ceil(targetAccounts / IDENTITY_BATCH_SIZE))
      : Math.ceil(currentPreview.totalIdentities / PAGE_LIMIT);

    if (!isCapped && !useCursorSearch) {
      for (let offset = 0; offset < currentPreview.totalIdentities; offset += PAGE_LIMIT) {
        identityOffsets.push(offset);
      }
    }

    const initialTotalTasks = accountOffsets.length + (isCapped ? estimatedIdentityPages : estimatedIdentityPages);

    this.progress.set({
      running: true,
      phase: isCapped ? 'fetching-accounts' : 'fetching-both',
      message: isCapped
        ? `Fetching up to ${targetAccounts.toLocaleString()} accounts (concurrency ${poolSize})...`
        : `Fetching accounts and identities in parallel (concurrency ${poolSize})...`,
      completedTasks: 0,
      totalTasks: Math.max(1, initialTotalTasks),
      accountsFetched: 0,
      accountsTarget: targetAccounts,
      identitiesFetched: 0,
      identitiesTarget: isCapped ? targetAccounts : currentPreview.totalIdentities,
      retries429: 0,
      failedTasks: 0,
      durationMs: 0,
      generatedAt: null,
    });

    const accountsCollector: RawSyncAccount[] = [];
    const identitiesCollector: RawSyncIdentity[] = [];
    const encodedFilter = encodeURIComponent(`sourceId eq "${source.id}"`);

    const makeAccountTask = (offset: number) => async () => {
      const page = await this.requestWith429Retry(
        () =>
          this.plugin.get<RawSyncAccount[]>(
            `/accounts/v1?filters=${encodedFilter}&offset=${offset}&limit=${PAGE_LIMIT}`,
            { signal: controller.signal }
          ),
        controller.signal
      );
      if (Array.isArray(page)) {
        accountsCollector.push(...page);
        this.progress.update((p) => ({
          ...p,
          accountsFetched: Math.min(targetAccounts, accountsCollector.length),
        }));
      }
    };

    const makeIdentityOffsetTask = (offset: number) => async () => {
      const page = await this.requestWith429Retry(
        () =>
          this.plugin.post<RawSyncIdentity[]>(
            `/search/v1?offset=${offset}&limit=${PAGE_LIMIT}`,
            {
              indices: ['identities'],
              query: { query: `@accounts(source.id:"${source.id}")` },
              queryResultFilter: {
                includes: ['id', 'name', 'attributes', 'identityState'],
              },
            },
            { signal: controller.signal }
          ),
        controller.signal
      );
      if (Array.isArray(page)) {
        identitiesCollector.push(...page);
        this.progress.update((p) => ({
          ...p,
          identitiesFetched: identitiesCollector.length,
        }));
      }
    };

    const fetchIdentitiesWithCursor = async () => {
      let searchAfter: string[] | undefined = undefined;
      while (!controller.signal.aborted) {
        const body: Record<string, unknown> = {
          indices: ['identities'],
          query: { query: `@accounts(source.id:"${source.id}")` },
          sort: ['id'],
          queryResultFilter: {
            includes: ['id', 'name', 'attributes', 'identityState'],
          },
        };
        if (searchAfter) {
          body['searchAfter'] = searchAfter;
        }

        const page = await this.requestWith429Retry(
          () =>
            this.plugin.post<RawSyncIdentity[]>(`/search/v1?limit=${SEARCH_CURSOR_LIMIT}`, body, {
              signal: controller.signal,
            }),
          controller.signal
        );

        const items = Array.isArray(page) ? page : [];
        if (items.length === 0) {
          break;
        }
        identitiesCollector.push(...items);
        this.progress.update((p) => ({
          ...p,
          completedTasks: p.completedTasks + 1,
          identitiesFetched: identitiesCollector.length,
        }));

        if (items.length < SEARCH_CURSOR_LIMIT) {
          break;
        }
        const lastId = items[items.length - 1]?.id;
        if (!lastId) break;
        searchAfter = [lastId];
      }
    };

    try {
      if (isCapped) {
        await this.runWorkerPool(
          accountOffsets.map((offset) => makeAccountTask(offset)),
          poolSize,
          controller.signal
        );

        if (controller.signal.aborted) return;

        const cappedAccounts = accountsCollector.slice(0, targetAccounts);
        accountsCollector.length = 0;
        accountsCollector.push(...cappedAccounts);

        const uniqueIds = Array.from(
          new Set(
            cappedAccounts
              .map((a) => a.identityId)
              .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          )
        );

        const idBatches: string[][] = [];
        for (let i = 0; i < uniqueIds.length; i += IDENTITY_BATCH_SIZE) {
          idBatches.push(uniqueIds.slice(i, i + IDENTITY_BATCH_SIZE));
        }

        this.progress.update((p) => ({
          ...p,
          phase: 'fetching-identities',
          message: `Correlating ${uniqueIds.length.toLocaleString()} linked identities...`,
          totalTasks: accountOffsets.length + idBatches.length,
          identitiesTarget: uniqueIds.length,
        }));

        const batchTasks = idBatches.map((batch) => async () => {
          const idQuery = `id:("${batch.join('" OR "')}")`;
          const res = await this.requestWith429Retry(
            () =>
              this.plugin.post<RawSyncIdentity[]>(
                `/search/v1?limit=${PAGE_LIMIT}`,
                {
                  indices: ['identities'],
                  query: { query: idQuery },
                  queryResultFilter: {
                    includes: ['id', 'name', 'attributes', 'identityState'],
                  },
                },
                { signal: controller.signal }
              ),
            controller.signal
          );
          if (Array.isArray(res)) {
            identitiesCollector.push(...res);
            this.progress.update((p) => ({
              ...p,
              identitiesFetched: identitiesCollector.length,
            }));
          }
        });

        await this.runWorkerPool(batchTasks, poolSize, controller.signal);
      } else if (useCursorSearch) {
        const accountTasks = accountOffsets.map((offset) => makeAccountTask(offset));
        await Promise.all([
          this.runWorkerPool(accountTasks, poolSize, controller.signal),
          fetchIdentitiesWithCursor(),
        ]);
      } else {
        const mixedTasks = [
          ...accountOffsets.map((offset) => makeAccountTask(offset)),
          ...identityOffsets.map((offset) => makeIdentityOffsetTask(offset)),
        ];
        await this.runWorkerPool(mixedTasks, poolSize, controller.signal);
      }

      if (controller.signal.aborted) return;

      this.reportSource.set(source);
      this.activeMappings.set(mappings);
      this.rawAccounts.set(accountsCollector);
      this.rawIdentities.set(identitiesCollector);

      const durationMs = Math.round(performance.now() - startTime);
      const summarySnap = this.summary();

      this.progress.update((p) => ({
        ...p,
        running: false,
        phase: 'complete',
        message: `Completed in ${(durationMs / 1000).toFixed(1)}s`,
        accountsFetched: accountsCollector.length,
        identitiesFetched: identitiesCollector.length,
        durationMs,
        generatedAt: new Date().toISOString(),
      }));

      this.apiLog.logEvent(
        'SUCCESS',
        'AttributeSyncChecker',
        `Generated Attribute Sync Report for "${source.name}"`,
        {
          sourceId: source.id,
          accounts: summarySnap.totalAccounts,
          identities: identitiesCollector.length,
          checks: summarySnap.totalChecks,
          willSync: summarySnap.willSyncCount,
          outOfSyncEnabled: summarySnap.outOfSyncEnabledCount,
          retries429: this.progress().retries429,
          durationMs,
        }
      );
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.progress.update((p) => ({
          ...p,
          running: false,
          phase: 'cancelled',
          message: 'Report run cancelled by user.',
          durationMs: Math.round(performance.now() - startTime),
        }));
        return;
      }

      const errMsg = this.formatApiError(err) || 'Failed to generate Attribute Sync Report.';
      this.progress.update((p) => ({
        ...p,
        running: false,
        phase: 'error',
        message: errMsg,
        errorMessage: errMsg,
        durationMs: Math.round(performance.now() - startTime),
      }));
    }
  }

  cancelReport(): void {
    this.reportAbort?.abort();
    this.progress.update((p) => ({
      ...p,
      running: false,
      phase: 'cancelled',
      message: 'Report run cancelled.',
    }));
  }

  clearReport(): void {
    this.reportAbort?.abort();
    this.reportSource.set(null);
    this.activeMappings.set([]);
    this.rawAccounts.set([]);
    this.rawIdentities.set([]);
    this.progress.set({ ...INITIAL_PROGRESS });
  }

  async syncIdentityAttributes(identityId: string): Promise<SyncActionResult> {
    try {
      await this.plugin.post<unknown>(
        `/identities/v1/${encodeURIComponent(identityId)}/synchronize-attributes`,
        {},
        { experimental: true }
      );
      return {
        success: true,
        message: 'Attribute synchronization triggered for identity.',
      };
    } catch (err: unknown) {
      return {
        success: false,
        message: this.formatApiError(err) || 'Failed to trigger identity attribute synchronization.',
      };
    }
  }

  async syncSourceAttributes(sourceId: string): Promise<SyncActionResult> {
    try {
      await this.plugin.post<unknown>(
        `/sources/v1/${encodeURIComponent(sourceId)}/synchronize-attributes`,
        {},
        { experimental: true }
      );
      return {
        success: true,
        message: 'Source-wide attribute synchronization job accepted.',
      };
    } catch (err: unknown) {
      return {
        success: false,
        message: this.formatApiError(err) || 'Failed to trigger source attribute synchronization.',
      };
    }
  }

  async exportFullSourceCsv(concurrency: number): Promise<void> {
    const currentPreview = this.preview();
    if (!currentPreview || currentPreview.mappings.length === 0) {
      return;
    }

    this.fullExportAbort?.abort();
    const controller = new AbortController();
    this.fullExportAbort = controller;
    this.lastFullExportFile.set(null);

    const startTime = performance.now();
    const source = currentPreview.source;
    const mappings = currentPreview.mappings;
    const mappedIdAttrs = Array.from(new Set(mappings.map((m) => m.name)));
    const poolSize = Math.max(1, Math.min(20, Math.round(concurrency || 8)));
    const ci = this.caseInsensitive();
    const trim = this.trimWhitespace();

    const safeName = source.name.replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `AttributeSyncReport_${safeName}_FULL_${this.formatFileTimestamp(new Date())}.csv`;

    const incFullRetry = () => {
      this.fullExportProgress.update((p) => ({ ...p, retries429: p.retries429 + 1 }));
    };

    this.fullExportProgress.set({
      running: true,
      phase: 'fetching-identities',
      message: `Loading ${currentPreview.totalIdentities.toLocaleString()} linked identities...`,
      identitiesFetched: 0,
      identitiesTarget: currentPreview.totalIdentities,
      accountsFetched: 0,
      accountsTarget: currentPreview.totalAccounts,
      rowsWritten: 0,
      willSyncCount: 0,
      outOfSyncEnabledCount: 0,
      retries429: 0,
      failedPages: 0,
      durationMs: 0,
      filename,
    });

    interface SlimIdentity {
      name: string;
      identityState: string;
      lifecycleState: string;
      values: Record<string, string>;
    }
    const slimMap = new Map<string, SlimIdentity>();

    const indexIdentityPage = (items: RawSyncIdentity[]) => {
      for (const idObj of items) {
        if (!idObj.id) continue;
        const values: Record<string, string> = {};
        for (const attr of mappedIdAttrs) {
          values[attr] = this.formatValue(idObj.attributes ? idObj.attributes[attr] : undefined);
        }
        slimMap.set(idObj.id, {
          name: idObj.name || idObj.id,
          identityState: this.resolveIdentityState(idObj),
          lifecycleState: this.resolveLifecycleState(idObj),
          values,
        });
      }
      this.fullExportProgress.update((p) => ({
        ...p,
        identitiesFetched: slimMap.size,
      }));
    };

    try {
      // Phase 1: Build slim correlated identity lookup
      if (currentPreview.totalIdentities > 10000) {
        let searchAfter: string[] | undefined = undefined;
        while (!controller.signal.aborted) {
          const body: Record<string, unknown> = {
            indices: ['identities'],
            query: { query: `@accounts(source.id:"${source.id}")` },
            sort: ['id'],
            queryResultFilter: {
              includes: ['id', 'name', 'attributes', 'identityState'],
            },
          };
          if (searchAfter) {
            body['searchAfter'] = searchAfter;
          }

          const page = await this.requestWith429Retry(
            () =>
              this.plugin.post<RawSyncIdentity[]>(`/search/v1?limit=${SEARCH_CURSOR_LIMIT}`, body, {
                signal: controller.signal,
              }),
            controller.signal,
            incFullRetry
          );

          const items = Array.isArray(page) ? page : [];
          if (items.length === 0) break;
          indexIdentityPage(items);
          if (items.length < SEARCH_CURSOR_LIMIT) break;
          const lastId = items[items.length - 1]?.id;
          if (!lastId) break;
          searchAfter = [lastId];
        }
      } else {
        const idOffsets: number[] = [];
        for (let offset = 0; offset < currentPreview.totalIdentities; offset += PAGE_LIMIT) {
          idOffsets.push(offset);
        }
        const idTasks = idOffsets.map((offset) => async () => {
          const page = await this.requestWith429Retry(
            () =>
              this.plugin.post<RawSyncIdentity[]>(
                `/search/v1?offset=${offset}&limit=${PAGE_LIMIT}`,
                {
                  indices: ['identities'],
                  query: { query: `@accounts(source.id:"${source.id}")` },
                  queryResultFilter: {
                    includes: ['id', 'name', 'attributes', 'identityState'],
                  },
                },
                { signal: controller.signal }
              ),
            controller.signal,
            incFullRetry
          );
          if (Array.isArray(page)) {
            indexIdentityPage(page);
          }
        });
        await this.runWorkerPool(idTasks, poolSize, controller.signal, {
          onTaskError: () =>
            this.fullExportProgress.update((p) => ({ ...p, failedPages: p.failedPages + 1 })),
        });
      }

      if (controller.signal.aborted) return;

      // Phase 2: Stream account pages directly into CSV chunks
      this.fullExportProgress.update((p) => ({
        ...p,
        phase: 'streaming-accounts',
        message: `Streaming ${currentPreview.totalAccounts.toLocaleString()} accounts to CSV (concurrency ${poolSize})...`,
      }));

      const csvChunks: string[] = [CSV_HEADERS.map((h) => this.csvCell(h)).join(',') + '\r\n'];
      const encodedFilter = encodeURIComponent(`sourceId eq "${source.id}"`);
      const accountOffsets: number[] = [];
      for (let offset = 0; offset < currentPreview.totalAccounts; offset += PAGE_LIMIT) {
        accountOffsets.push(offset);
      }

      const accountTasks = accountOffsets.map((offset) => async () => {
        const page = await this.requestWith429Retry(
          () =>
            this.plugin.get<RawSyncAccount[]>(
              `/accounts/v1?filters=${encodedFilter}&offset=${offset}&limit=${PAGE_LIMIT}`,
              { signal: controller.signal }
            ),
          controller.signal,
          incFullRetry
        );

        const accounts = Array.isArray(page) ? page : [];
        if (accounts.length === 0) return;

        const pageLines: string[] = [];
        let pageWillSync = 0;
        let pageOutEnabled = 0;

        for (const acct of accounts) {
          const identityId = acct.identityId || null;
          const linked = identityId ? slimMap.get(identityId) : undefined;
          const isUncorrelated = !linked;
          const identityName = linked?.name || (identityId ? identityId : 'Uncorrelated');
          const identityState = linked?.identityState || 'N/A';
          const lifecycleState = linked?.lifecycleState || 'N/A';
          const accountName = acct.name || acct.nativeIdentity || acct.id;
          const accountNativeId = acct.nativeIdentity || '';
          const accountDisabled = Boolean(acct.disabled);
          const accountLocked = Boolean(acct.locked);
          const isInactiveLongTerm = identityState.toUpperCase() === 'INACTIVE_LONG_TERM';
          const syncEligible = !isUncorrelated && !isInactiveLongTerm;

          for (const mapping of mappings) {
            const identityValue = linked ? linked.values[mapping.name] ?? '' : '';
            const accountValue = this.formatValue(
              acct.attributes ? acct.attributes[mapping.target] : undefined
            );

            let left = identityValue;
            let right = accountValue;
            if (trim) {
              left = left.trim();
              right = right.trim();
            }
            if (ci) {
              left = left.toLowerCase();
              right = right.toLowerCase();
            }

            const inSync = left === right;
            const willSync = !inSync && mapping.enabled && syncEligible;
            if (!inSync && mapping.enabled) pageOutEnabled++;
            if (willSync) pageWillSync++;

            pageLines.push(
              [
                identityName,
                identityState,
                lifecycleState,
                accountName,
                accountNativeId,
                accountDisabled ? 'TRUE' : 'FALSE',
                accountLocked ? 'TRUE' : 'FALSE',
                mapping.name,
                mapping.target,
                mapping.enabled ? 'TRUE' : 'FALSE',
                identityValue,
                accountValue,
                inSync ? 'TRUE' : 'FALSE',
                willSync ? 'TRUE' : 'FALSE',
                syncEligible ? 'TRUE' : 'FALSE',
              ]
                .map((v) => this.csvCell(v))
                .join(',')
            );
          }
        }

        if (pageLines.length > 0) {
          csvChunks.push(pageLines.join('\r\n') + '\r\n');
        }

        this.fullExportProgress.update((p) => ({
          ...p,
          accountsFetched: p.accountsFetched + accounts.length,
          rowsWritten: p.rowsWritten + pageLines.length,
          willSyncCount: p.willSyncCount + pageWillSync,
          outOfSyncEnabledCount: p.outOfSyncEnabledCount + pageOutEnabled,
        }));
      });

      await this.runWorkerPool(accountTasks, poolSize, controller.signal, {
        onTaskError: () =>
          this.fullExportProgress.update((p) => ({ ...p, failedPages: p.failedPages + 1 })),
      });

      if (controller.signal.aborted) return;

      const blob = new Blob(csvChunks, { type: 'text/csv;charset=utf-8;' });
      this.lastFullExportFile.set({ blob, filename });
      this.triggerBlobDownload(blob, filename);

      const durationMs = Math.round(performance.now() - startTime);
      const snap = this.fullExportProgress();

      this.fullExportProgress.update((p) => ({
        ...p,
        running: false,
        phase: 'complete',
        message: `Exported ${snap.rowsWritten.toLocaleString()} rows in ${(durationMs / 1000).toFixed(1)}s`,
        durationMs,
      }));

      this.apiLog.logEvent(
        'SUCCESS',
        'AttributeSyncChecker',
        `Exported full-source CSV for "${source.name}" (${snap.rowsWritten.toLocaleString()} rows)`,
        {
          sourceId: source.id,
          accounts: snap.accountsFetched,
          identities: snap.identitiesFetched,
          rowsWritten: snap.rowsWritten,
          willSync: snap.willSyncCount,
          outOfSyncEnabled: snap.outOfSyncEnabledCount,
          retries429: snap.retries429,
          failedPages: snap.failedPages,
          durationMs,
        }
      );
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.fullExportProgress.update((p) => ({
          ...p,
          running: false,
          phase: 'cancelled',
          message: 'Full export cancelled by user.',
          durationMs: Math.round(performance.now() - startTime),
        }));
        return;
      }

      const errMsg = this.formatApiError(err) || 'Failed to export full-source CSV.';
      this.fullExportProgress.update((p) => ({
        ...p,
        running: false,
        phase: 'error',
        message: errMsg,
        errorMessage: errMsg,
        durationMs: Math.round(performance.now() - startTime),
      }));
    }
  }

  downloadLastFullExport(): void {
    const file = this.lastFullExportFile();
    if (file) {
      this.triggerBlobDownload(file.blob, file.filename);
    }
  }

  cancelFullExport(): void {
    this.fullExportAbort?.abort();
    this.fullExportProgress.update((p) => ({
      ...p,
      running: false,
      phase: 'cancelled',
      message: 'Full export cancelled.',
    }));
  }

  resetFullExport(): void {
    this.fullExportAbort?.abort();
    this.lastFullExportFile.set(null);
    this.fullExportProgress.set({ ...INITIAL_FULL_EXPORT_PROGRESS });
  }

  async runBulkIdentitySync(targets: BulkSyncTarget[], concurrency: number): Promise<void> {
    if (targets.length === 0) return;

    this.bulkSyncAbort?.abort();
    const controller = new AbortController();
    this.bulkSyncAbort = controller;

    const startTime = performance.now();
    const poolSize = Math.max(1, Math.min(10, Math.round(concurrency || 5)));

    const initialResults: BulkSyncItemResult[] = targets.map((target) => ({
      target,
      status: 'pending',
    }));

    this.bulkSyncProgress.set({
      running: true,
      phase: 'running',
      total: targets.length,
      completed: 0,
      succeeded: 0,
      failed: 0,
      retries429: 0,
      durationMs: 0,
      results: initialResults,
    });

    const updateItemStatus = (
      idx: number,
      status: BulkSyncItemResult['status'],
      message?: string
    ) => {
      this.bulkSyncProgress.update((p) => {
        const nextResults = [...p.results];
        nextResults[idx] = { ...nextResults[idx], status, message };
        const succeeded = status === 'success' ? p.succeeded + 1 : p.succeeded;
        const failed = status === 'failed' ? p.failed + 1 : p.failed;
        const completed = status === 'success' || status === 'failed' ? p.completed + 1 : p.completed;
        return { ...p, succeeded, failed, completed, results: nextResults };
      });
    };

    const tasks = targets.map((target, idx) => async () => {
      if (controller.signal.aborted) return;
      updateItemStatus(idx, 'running');
      try {
        await this.requestWith429Retry(
          () =>
            this.plugin.post<unknown>(
              `/identities/v1/${encodeURIComponent(target.identityId)}/synchronize-attributes`,
              {},
              { experimental: true, signal: controller.signal }
            ),
          controller.signal,
          () => this.bulkSyncProgress.update((p) => ({ ...p, retries429: p.retries429 + 1 }))
        );
        updateItemStatus(idx, 'success', 'Synchronization triggered');
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        updateItemStatus(idx, 'failed', this.formatApiError(err) || 'Sync request failed');
      }
    });

    try {
      await this.runWorkerPool(tasks, poolSize, controller.signal, {
        onTaskComplete: () => {},
        onTaskError: () => {},
      });
      if (controller.signal.aborted) return;

      const durationMs = Math.round(performance.now() - startTime);
      const snap = this.bulkSyncProgress();

      this.bulkSyncProgress.update((p) => ({
        ...p,
        running: false,
        phase: 'complete',
        durationMs,
      }));

      this.apiLog.logEvent(
        snap.failed > 0 ? 'WARN' : 'SUCCESS',
        'AttributeSyncChecker',
        `Bulk identity attribute sync finished: ${snap.succeeded}/${snap.total} succeeded`,
        {
          total: snap.total,
          succeeded: snap.succeeded,
          failed: snap.failed,
          retries429: snap.retries429,
          durationMs,
        }
      );
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.bulkSyncProgress.update((p) => ({
          ...p,
          running: false,
          phase: 'cancelled',
          durationMs: Math.round(performance.now() - startTime),
        }));
      }
    }
  }

  cancelBulkSync(): void {
    this.bulkSyncAbort?.abort();
    this.bulkSyncProgress.update((p) => ({
      ...p,
      running: false,
      phase: 'cancelled',
    }));
  }

  resetBulkSync(): void {
    this.bulkSyncAbort?.abort();
    this.bulkSyncProgress.set({ ...INITIAL_BULK_SYNC_PROGRESS });
  }

  csvCell(value: string): string {
    const str = value ?? '';
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  formatFileTimestamp(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
      d.getMinutes()
    )}${pad(d.getSeconds())}`;
  }

  triggerBlobDownload(blob: Blob, filename: string): void {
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

  private async runWorkerPool(
    tasks: Array<() => Promise<void>>,
    concurrency: number,
    signal: AbortSignal,
    callbacks?: {
      onTaskComplete?: () => void;
      onTaskError?: () => void;
    }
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
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            throw err;
          }
          if (callbacks?.onTaskError) {
            callbacks.onTaskError();
          } else {
            this.progress.update((p) => ({
              ...p,
              failedTasks: p.failedTasks + 1,
            }));
          }
        } finally {
          if (!signal.aborted) {
            if (callbacks?.onTaskComplete) {
              callbacks.onTaskComplete();
            } else if (!callbacks?.onTaskError) {
              this.progress.update((p) => ({
                ...p,
                completedTasks: p.completedTasks + 1,
              }));
            }
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  private async requestWith429Retry<T>(
    fn: () => Promise<T>,
    signal: AbortSignal,
    onRetry?: () => void
  ): Promise<T> {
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
          if (onRetry) {
            onRetry();
          } else {
            this.progress.update((p) => ({
              ...p,
              retries429: p.retries429 + 1,
            }));
          }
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

  private resolveIdentityState(identity?: RawSyncIdentity): string {
    if (!identity) return 'N/A';
    if (identity.identityState) return String(identity.identityState);
    const attrState = identity.attributes?.['identityState'];
    return attrState ? String(attrState) : 'N/A';
  }

  private resolveLifecycleState(identity?: RawSyncIdentity): string {
    if (!identity) return 'N/A';
    const lcs = identity.attributes?.['cloudLifecycleState'];
    return lcs ? String(lcs) : 'N/A';
  }

  private formatValue(val: unknown): string {
    if (val === null || val === undefined) return '';
    if (Array.isArray(val)) {
      return val.map((v) => (v === null || v === undefined ? '' : String(v))).join(', ');
    }
    if (typeof val === 'object') {
      return JSON.stringify(val);
    }
    return String(val);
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
