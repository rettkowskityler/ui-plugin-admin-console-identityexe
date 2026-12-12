import {
  ReportColumnDefinition,
  ReportDynamicMetadata,
  ReportExecutionContext,
  ReportExecutionResult,
  ReportFilterOption,
  ReportPluginModule,
  ReportRunParams,
} from '@core';

const CORE_ACCOUNT_COLUMNS: ReportColumnDefinition[] = [
  {
    key: 'sourceName',
    label: 'Source Name',
    group: 'Core Account Fields',
    defaultSelected: true,
    type: 'badge',
    description: 'Name of the source system the account belongs to',
  },
  {
    key: 'name',
    label: 'Account Name',
    group: 'Core Account Fields',
    defaultSelected: true,
    description: 'Display name of the account',
  },
  {
    key: 'nativeIdentity',
    label: 'Native Identity',
    group: 'Core Account Fields',
    defaultSelected: true,
    description: 'Unique native identifier on the target source',
  },
  {
    key: 'identityName',
    label: 'Correlated Identity',
    group: 'Identity Correlation',
    defaultSelected: true,
    description: 'Name of the correlated SailPoint Identity',
  },
  {
    key: 'identityId',
    label: 'Identity ID',
    group: 'Identity Correlation',
    defaultSelected: false,
    description: 'UUID of the correlated SailPoint Identity',
  },
  {
    key: 'uncorrelated',
    label: 'Uncorrelated',
    group: 'Identity Correlation',
    defaultSelected: true,
    type: 'boolean',
    description: 'True if the account is not correlated to a real identity',
  },
  {
    key: 'manuallyCorrelated',
    label: 'Manually Correlated',
    group: 'Identity Correlation',
    defaultSelected: false,
    type: 'boolean',
    description: 'True if an admin manually correlated this account',
  },
  {
    key: 'disabled',
    label: 'Disabled',
    group: 'Account Status',
    defaultSelected: true,
    type: 'boolean',
    description: 'Whether the account is currently disabled',
  },
  {
    key: 'locked',
    label: 'Locked',
    group: 'Account Status',
    defaultSelected: true,
    type: 'boolean',
    description: 'Whether the account is currently locked',
  },
  {
    key: 'hasEntitlements',
    label: 'Has Entitlements',
    group: 'Account Status',
    defaultSelected: true,
    type: 'boolean',
    description: 'Whether the account holds one or more entitlements',
  },
  {
    key: 'authoritative',
    label: 'Authoritative Account',
    group: 'Account Status',
    defaultSelected: false,
    type: 'boolean',
    description: 'Whether this account originates from an authoritative source',
  },
  {
    key: 'isMachine',
    label: 'Machine Account',
    group: 'Account Status',
    defaultSelected: false,
    type: 'boolean',
    description: 'Whether this account is classified as a machine/service account',
  },
  {
    key: 'systemAccount',
    label: 'System Account',
    group: 'Account Status',
    defaultSelected: false,
    type: 'boolean',
  },
  {
    key: 'sourceId',
    label: 'Source ID',
    group: 'Core Account Fields',
    defaultSelected: false,
  },
  {
    key: 'id',
    label: 'Account ID',
    group: 'Core Account Fields',
    defaultSelected: false,
  },
  {
    key: 'uuid',
    label: 'Account UUID',
    group: 'Core Account Fields',
    defaultSelected: false,
  },
  {
    key: 'sourceOwnerName',
    label: 'Source Owner',
    group: 'Core Account Fields',
    defaultSelected: false,
  },
  {
    key: 'origin',
    label: 'Origin',
    group: 'Core Account Fields',
    defaultSelected: false,
  },
  {
    key: 'connectionType',
    label: 'Connection Type',
    group: 'Core Account Fields',
    defaultSelected: false,
  },
  {
    key: 'created',
    label: 'Created Date',
    group: 'Timestamps',
    defaultSelected: true,
    type: 'date',
  },
  {
    key: 'modified',
    label: 'Last Modified',
    group: 'Timestamps',
    defaultSelected: true,
    type: 'date',
  },
];

async function discoverSchemaColumnsForSources(
  ctx: ReportExecutionContext,
  sourceIds: string[],
  sourceNameMap: Map<string, string>
): Promise<ReportColumnDefinition[]> {
  const discoveredMap = new Map<string, { label: string; sources: Set<string>; type?: string }>();

  // 1. Query source schemas in parallel (up to 8 sources at once to stay fast)
  const targetIds = sourceIds.slice(0, 12);
  await Promise.allSettled(
    targetIds.map(async (sourceId) => {
      const sourceName = sourceNameMap.get(sourceId) || sourceId;
      try {
        const schemas = await ctx.plugin.get<any[]>(`/sources/v1/${encodeURIComponent(sourceId)}/schemas`);
        if (Array.isArray(schemas)) {
          for (const schema of schemas) {
            if (schema?.name === 'account' || !schema?.name || schemas.length === 1) {
              const attrs = Array.isArray(schema?.attributes) ? schema.attributes : [];
              for (const attr of attrs) {
                const attrName = String(attr?.name || '').trim();
                if (!attrName) continue;
                const key = `attributes.${attrName}`;
                const existing = discoveredMap.get(key);
                if (existing) {
                  existing.sources.add(sourceName);
                } else {
                  discoveredMap.set(key, {
                    label: `${attrName}`,
                    sources: new Set([sourceName]),
                    type: attr?.type === 'BOOLEAN' ? 'boolean' : 'string',
                  });
                }
              }
            }
          }
        }
      } catch {
        // Ignore schema lookup errors for individual sources
      }

      // Also sample 2 accounts from the source to pick up any dynamic/unschematized attributes
      try {
        const sampleAccounts = await ctx.plugin.get<any[]>(
          `/accounts/v1?limit=2&filters=${encodeURIComponent(`sourceId eq "${sourceId}"`)}`
        );
        if (Array.isArray(sampleAccounts)) {
          for (const acc of sampleAccounts) {
            if (acc?.attributes && typeof acc.attributes === 'object') {
              for (const attrKey of Object.keys(acc.attributes)) {
                const key = `attributes.${attrKey}`;
                const existing = discoveredMap.get(key);
                if (existing) {
                  existing.sources.add(sourceName);
                } else {
                  discoveredMap.set(key, {
                    label: attrKey,
                    sources: new Set([sourceName]),
                  });
                }
              }
            }
          }
        }
      } catch {
        // Ignore sample lookup errors
      }
    })
  );

  const schemaCols: ReportColumnDefinition[] = [];
  for (const [key, meta] of Array.from(discoveredMap.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const sourceList = Array.from(meta.sources);
    const sourceDesc =
      sourceList.length > 3
        ? `${sourceList.slice(0, 3).join(', ')} +${sourceList.length - 3} more`
        : sourceList.join(', ');
    schemaCols.push({
      key,
      label: `Attr: ${meta.label}`,
      group: 'Source Schema Attributes',
      defaultSelected: ['attributes.mail', 'attributes.email', 'attributes.sAMAccountName', 'attributes.department', 'attributes.id'].includes(key),
      type: (meta.type as any) || 'string',
      description: `Source attribute (${sourceDesc})`,
    });
  }

  return schemaCols;
}

export const MultiSourceAccountsReport: ReportPluginModule = {
  id: 'multi-source-accounts',
  name: 'Multi-Source Accounts Report',
  description:
    'Select one or multiple target/authoritative sources across your tenant, dynamically inspect their account schema attributes, choose the exact columns to include, and export a unified cross-source accounts report.',
  category: 'Accounts & Sources',
  icon: 'pi pi-database',
  version: '1.2.0',
  author: 'Administrator Console',
  tags: ['Accounts', 'Multi-Source', 'Schema Columns', 'Correlation', 'Universal'],
  endpointsUsed: [
    'GET /sources/v1',
    'GET /sources/v1/{id}/schemas',
    'GET /accounts/v1',
  ],

  async loadMetadata(ctx: ReportExecutionContext): Promise<ReportDynamicMetadata> {
    let sources: any[] = [];
    try {
      const res = await ctx.plugin.get<any[]>('/sources/v1?limit=250&sorters=name');
      sources = Array.isArray(res) ? res : [];
    } catch {
      sources = [];
    }

    const sourceNameMap = new Map<string, string>();
    const sourceOptions: ReportFilterOption[] = sources.map((src) => {
      const id = String(src.id || '');
      const name = String(src.name || id);
      sourceNameMap.set(id, name);
      return {
        label: name,
        value: id,
        badge: src.authoritative ? 'Authoritative' : String(src.type || 'Connector'),
        description: src.description || undefined,
      };
    });

    // Default to first 3 sources (or all if <= 3) so the user immediately sees schema attributes
    const defaultSourceIds = sourceOptions.slice(0, Math.min(3, sourceOptions.length)).map((s) => s.value);

    const schemaCols =
      defaultSourceIds.length > 0
        ? await discoverSchemaColumnsForSources(ctx, defaultSourceIds, sourceNameMap)
        : [];

    return {
      filters: [
        {
          key: 'sourceIds',
          label: 'Target Sources (Multi-Select)',
          type: 'multiselect',
          description:
            'Select one or more sources to pull accounts from. Selecting sources automatically discovers their account schema attributes for column selection.',
          placeholder: 'Select sources (or leave empty for all sources)...',
          options: sourceOptions,
          defaultValue: defaultSourceIds,
          triggersColumnDiscovery: true,
        },
        {
          key: 'correlationStatus',
          label: 'Correlation Filter',
          type: 'select',
          options: [
            { label: 'All Accounts (Correlated & Uncorrelated)', value: 'ALL' },
            { label: 'Correlated Accounts Only', value: 'CORRELATED' },
            { label: 'Uncorrelated Accounts Only', value: 'UNCORRELATED' },
          ],
          defaultValue: 'ALL',
        },
        {
          key: 'accountState',
          label: 'Account Status Filter',
          type: 'select',
          options: [
            { label: 'All Account States', value: 'ALL' },
            { label: 'Enabled Accounts Only', value: 'ENABLED' },
            { label: 'Disabled Accounts Only', value: 'DISABLED' },
            { label: 'Locked Accounts Only', value: 'LOCKED' },
          ],
          defaultValue: 'ALL',
        },
        {
          key: 'maxPerSource',
          label: 'Max Accounts Per Source',
          type: 'select',
          options: [
            { label: 'All Accounts / Source (No Limit)', value: 'ALL' },
            { label: '250 Accounts / Source (Fast Preview)', value: '250' },
            { label: '500 Accounts / Source', value: '500' },
            { label: '1,000 Accounts / Source', value: '1000' },
            { label: '2,500 Accounts / Source', value: '2500' },
          ],
          defaultValue: 'ALL',
        },
        {
          key: 'searchKeyword',
          label: 'Account Name / Native ID Filter',
          type: 'text',
          placeholder: 'Optional account name or nativeIdentity filter...',
          defaultValue: '',
        },
      ],
      availableColumns: [...CORE_ACCOUNT_COLUMNS, ...schemaCols],
      defaultFilters: {
        sourceIds: defaultSourceIds,
        correlationStatus: 'ALL',
        accountState: 'ALL',
        maxPerSource: 'ALL',
        searchKeyword: '',
      },
      notes: `Discovered ${sourceOptions.length} source(s) and ${schemaCols.length} source schema attribute column(s).`,
    };
  },

  async onFilterChange(
    ctx: ReportExecutionContext,
    currentFilters: Record<string, any>,
    currentMetadata: ReportDynamicMetadata
  ): Promise<Partial<ReportDynamicMetadata> | void> {
    const selectedSourceIds: string[] = Array.isArray(currentFilters['sourceIds'])
      ? currentFilters['sourceIds']
      : [];

    const sourceField = currentMetadata.filters.find((f) => f.key === 'sourceIds');
    const sourceNameMap = new Map<string, string>();
    for (const opt of sourceField?.options || []) {
      sourceNameMap.set(opt.value, opt.label);
    }

    const targetIds =
      selectedSourceIds.length > 0
        ? selectedSourceIds
        : Array.from(sourceNameMap.keys()).slice(0, 6);

    const schemaCols = await discoverSchemaColumnsForSources(ctx, targetIds, sourceNameMap);

    return {
      availableColumns: [...CORE_ACCOUNT_COLUMNS, ...schemaCols],
      notes: `Discovered ${schemaCols.length} schema attribute(s) across ${targetIds.length} selected source(s).`,
    };
  },

  async run(ctx: ReportExecutionContext, params: ReportRunParams): Promise<ReportExecutionResult> {
    const selectedSourceIds: string[] = Array.isArray(params.filters['sourceIds'])
      ? params.filters['sourceIds']
      : [];
    const correlationStatus = String(params.filters['correlationStatus'] || 'ALL');
    const accountState = String(params.filters['accountState'] || 'ALL');
    const maxPerSourceRaw = String(params.filters['maxPerSource'] || 'ALL').toUpperCase();
    const maxPerSource =
      maxPerSourceRaw === 'ALL'
        ? Number.MAX_SAFE_INTEGER
        : parseInt(maxPerSourceRaw, 10) || Number.MAX_SAFE_INTEGER;
    const searchKeyword = String(params.filters['searchKeyword'] || '').trim().toLowerCase();

    ctx.reportProgress('Resolving target sources...', 5, 0);

    let targetSources: Array<{ id: string; name: string }> = [];
    const allSources = await ctx.plugin.get<any[]>('/sources/v1?limit=250&sorters=name');
    const sourceList = Array.isArray(allSources) ? allSources : [];

    if (selectedSourceIds.length > 0) {
      const idSet = new Set(selectedSourceIds);
      targetSources = sourceList
        .filter((s) => idSet.has(String(s.id)))
        .map((s) => ({ id: String(s.id), name: String(s.name || s.id) }));
    } else {
      targetSources = sourceList.map((s) => ({ id: String(s.id), name: String(s.name || s.id) }));
    }

    const allAccounts: any[] = [];
    const warnings: string[] = [];
    const pageSize = 250;

    for (let i = 0; i < targetSources.length; i++) {
      const src = targetSources[i];
      const basePercent = 10 + Math.round((i / Math.max(targetSources.length, 1)) * 80);
      ctx.reportProgress(
        `Fetching accounts from ${src.name} (${i + 1}/${targetSources.length})...`,
        basePercent,
        allAccounts.length
      );

      let offset = 0;
      let fetchedForSource = 0;

      while (fetchedForSource < maxPerSource) {
        const limit = Math.min(pageSize, maxPerSource - fetchedForSource);
        const filterParts: string[] = [`sourceId eq "${src.id}"`];
        if (correlationStatus === 'CORRELATED') {
          filterParts.push('uncorrelated eq false');
        } else if (correlationStatus === 'UNCORRELATED') {
          filterParts.push('uncorrelated eq true');
        }

        const filterQuery = filterParts.join(' and ');
        const url = `/accounts/v1?limit=${limit}&offset=${offset}&filters=${encodeURIComponent(filterQuery)}`;

        try {
          const page = await ctx.plugin.get<any[]>(url);
          const items = Array.isArray(page) ? page : [];
          if (items.length === 0) {
            break;
          }
          allAccounts.push(...items);
          fetchedForSource += items.length;
          offset += items.length;
          if (items.length < limit) {
            break;
          }
        } catch (err: any) {
          warnings.push(`Failed to fetch accounts for source "${src.name}": ${err?.message || err}`);
          break;
        }
      }
    }

    ctx.reportProgress('Processing and flattening account attributes...', 92, allAccounts.length);

    // Apply client-side refinements (accountState, searchKeyword) and flatten attributes
    const rows: Record<string, any>[] = [];

    for (const acc of allAccounts) {
      if (accountState === 'ENABLED' && acc.disabled) continue;
      if (accountState === 'DISABLED' && !acc.disabled) continue;
      if (accountState === 'LOCKED' && !acc.locked) continue;

      if (searchKeyword) {
        const nameMatch = String(acc.name || '').toLowerCase().includes(searchKeyword);
        const nativeMatch = String(acc.nativeIdentity || '').toLowerCase().includes(searchKeyword);
        const idNameMatch = String(acc.identity?.name || '').toLowerCase().includes(searchKeyword);
        if (!nameMatch && !nativeMatch && !idNameMatch) continue;
      }

      const row: Record<string, any> = {
        id: acc.id ?? '',
        uuid: acc.uuid ?? '',
        name: acc.name ?? acc.nativeIdentity ?? '',
        nativeIdentity: acc.nativeIdentity ?? '',
        sourceId: acc.sourceId ?? '',
        sourceName: acc.sourceName ?? '',
        sourceOwnerName: acc.sourceOwner?.name ?? '',
        identityId: acc.identityId ?? acc.identity?.id ?? '',
        identityName: acc.identity?.name ?? '',
        uncorrelated: Boolean(acc.uncorrelated),
        manuallyCorrelated: Boolean(acc.manuallyCorrelated),
        disabled: Boolean(acc.disabled),
        locked: Boolean(acc.locked),
        hasEntitlements: Boolean(acc.hasEntitlements),
        authoritative: Boolean(acc.authoritative),
        isMachine: Boolean(acc.isMachine),
        systemAccount: Boolean(acc.systemAccount),
        origin: acc.origin ?? '',
        connectionType: acc.connectionType ?? '',
        created: acc.created ?? '',
        modified: acc.modified ?? '',
        _raw: acc,
      };

      if (acc.attributes && typeof acc.attributes === 'object') {
        for (const [attrKey, attrVal] of Object.entries(acc.attributes)) {
          row[`attributes.${attrKey}`] =
            Array.isArray(attrVal)
              ? attrVal.join('; ')
              : attrVal !== null && typeof attrVal === 'object'
              ? JSON.stringify(attrVal)
              : attrVal ?? '';
        }
      }

      rows.push(row);
    }

    const uniqueSourcesInResult = new Set(rows.map((r) => r['sourceName']).filter(Boolean)).size;
    const correlatedCount = rows.filter((r) => !r['uncorrelated']).length;
    const uncorrelatedCount = rows.filter((r) => r['uncorrelated']).length;
    const disabledCount = rows.filter((r) => r['disabled']).length;

    ctx.reportProgress('Multi-Source Accounts Report ready.', 100, rows.length);

    return {
      rows,
      totalCount: rows.length,
      warnings: warnings.length > 0 ? warnings : undefined,
      summaryMetrics: [
        {
          label: 'Total Accounts',
          value: rows.length,
          icon: 'pi pi-users',
          tone: 'primary',
          subtext: `Across ${uniqueSourcesInResult} source(s)`,
        },
        {
          label: 'Correlated',
          value: correlatedCount,
          icon: 'pi pi-check-circle',
          tone: 'success',
          subtext: rows.length ? `${Math.round((correlatedCount / rows.length) * 100)}% of total` : '0%',
        },
        {
          label: 'Uncorrelated',
          value: uncorrelatedCount,
          icon: 'pi pi-exclamation-circle',
          tone: uncorrelatedCount > 0 ? 'warn' : 'info',
          subtext: 'Orphan / uncorrelated accounts',
        },
        {
          label: 'Disabled Accounts',
          value: disabledCount,
          icon: 'pi pi-ban',
          tone: disabledCount > 0 ? 'danger' : 'info',
          subtext: `${rows.length - disabledCount} active/enabled`,
        },
      ],
    };
  },
};

export default MultiSourceAccountsReport;
