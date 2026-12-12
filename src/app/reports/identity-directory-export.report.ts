import {
  ReportColumnDefinition,
  ReportDynamicMetadata,
  ReportExecutionContext,
  ReportExecutionResult,
  ReportFilterOption,
  ReportPluginModule,
  ReportRunParams,
} from '@core';

const CORE_IDENTITY_COLUMNS: ReportColumnDefinition[] = [
  {
    key: 'displayName',
    label: 'Display Name',
    group: 'Core Identity Fields',
    defaultSelected: true,
    description: 'Primary display name of the identity',
  },
  {
    key: 'name',
    label: 'Username / Account Name',
    group: 'Core Identity Fields',
    defaultSelected: true,
    description: 'Unique identity username / alias',
  },
  {
    key: 'email',
    label: 'Email Address',
    group: 'Core Identity Fields',
    defaultSelected: true,
    description: 'Primary work email address',
  },
  {
    key: 'authSourceName',
    label: 'Authoritative Source',
    group: 'Core Identity Fields',
    defaultSelected: true,
    type: 'badge',
    description: 'Authoritative source that governs this identity',
  },
  {
    key: 'identityProfileName',
    label: 'Identity Profile',
    group: 'Core Identity Fields',
    defaultSelected: true,
    description: 'Linked Identity Profile name',
  },
  {
    key: 'cloudLifecycleState',
    label: 'Lifecycle State (LCS)',
    group: 'Core Identity Fields',
    defaultSelected: true,
    type: 'badge',
    description: 'Current cloudLifecycleState (active, inactive, prehire, terminated, etc.)',
  },
  {
    key: 'status',
    label: 'Registration / Identity Status',
    group: 'Core Identity Fields',
    defaultSelected: true,
    type: 'badge',
    description: 'ISC registration status (ACTIVE, UNREGISTERED, INVITED, etc.)',
  },
  {
    key: 'managerName',
    label: 'Manager',
    group: 'Core Identity Fields',
    defaultSelected: true,
    description: 'Assigned manager display name',
  },
  {
    key: 'isManager',
    label: 'Is Manager',
    group: 'Core Identity Fields',
    defaultSelected: false,
    type: 'boolean',
    description: 'True if this identity manages direct reports',
  },
  {
    key: 'inactive',
    label: 'Inactive Flag',
    group: 'Core Identity Fields',
    defaultSelected: false,
    type: 'boolean',
  },
  {
    key: 'id',
    label: 'Identity ID',
    group: 'Core Identity Fields',
    defaultSelected: false,
    description: 'Internal SailPoint Identity UUID',
  },
  {
    key: 'authSourceId',
    label: 'Authoritative Source ID',
    group: 'Core Identity Fields',
    defaultSelected: false,
  },
  {
    key: 'accessCount',
    label: 'Total Access Items',
    group: 'Access & Governance Metrics',
    defaultSelected: true,
    type: 'number',
  },
  {
    key: 'roleCount',
    label: 'Assigned Roles',
    group: 'Access & Governance Metrics',
    defaultSelected: true,
    type: 'number',
  },
  {
    key: 'accessProfileCount',
    label: 'Access Profiles',
    group: 'Access & Governance Metrics',
    defaultSelected: true,
    type: 'number',
  },
  {
    key: 'entitlementCount',
    label: 'Entitlements',
    group: 'Access & Governance Metrics',
    defaultSelected: true,
    type: 'number',
  },
];

const DEFAULT_SELECTED_ATTR_KEYS = new Set([
  'attributes.uid',
  'attributes.firstname',
  'attributes.lastname',
  'attributes.department',
  'attributes.jobTitle',
  'attributes.location',
  'attributes.identificationNumber',
  'attributes.types',
]);

function cleanDisplayLabel(name: string, displayName?: string): string {
  if (!displayName || displayName.startsWith('att_')) {
    // Convert camelCase to Title Case
    return name
      .replace(/([A-Z])/g, ' $1')
      .replace(/^./, (s) => s.toUpperCase())
      .trim();
  }
  return displayName;
}

export const IdentityDirectoryExportReport: ReportPluginModule = {
  id: 'identity-directory-export',
  name: 'Identity Directory & Auth Source Report',
  description:
    'Pull all identities across your tenant with filtering by Authoritative Source / Identity Profile and Lifecycle State, and dynamically choose any standard or custom Identity Attributes to include as columns.',
  category: 'Identities & Access',
  icon: 'pi pi-users',
  version: '1.2.0',
  author: 'Administrator Console',
  tags: ['Identities', 'Authoritative Source', 'Identity Attributes', 'Lifecycle State', 'Universal'],
  endpointsUsed: [
    'GET /identity-profiles/v1',
    'GET /identity-attributes/v1',
    'POST /search/v1 (indices: identities)',
    'GET /identities/v1',
  ],

  async loadMetadata(ctx: ReportExecutionContext): Promise<ReportDynamicMetadata> {
    const [profilesRes, authSourcesRes, idAttrsRes, sampleSearchRes] = await Promise.allSettled([
      ctx.plugin.get<any[]>('/identity-profiles/v1?limit=250'),
      ctx.plugin.get<any[]>(`/sources/v1?limit=250&filters=${encodeURIComponent('authoritative eq true')}`),
      ctx.plugin.get<any[]>('/identity-attributes/v1'),
      ctx.plugin.post<any[]>('/search/v1?limit=5', {
        indices: ['identities'],
        query: { query: '*' },
      }),
    ]);

    // 1. Build Authoritative Source filter options
    const authSourceMap = new Map<string, { id: string; name: string; profileName?: string }>();

    if (profilesRes.status === 'fulfilled' && Array.isArray(profilesRes.value)) {
      for (const prof of profilesRes.value) {
        const srcId = String(prof?.authoritativeSource?.id || '').trim();
        const srcName = String(prof?.authoritativeSource?.name || prof?.name || srcId).trim();
        if (srcId) {
          authSourceMap.set(srcId, {
            id: srcId,
            name: srcName,
            profileName: String(prof?.name || ''),
          });
        }
      }
    }

    if (authSourcesRes.status === 'fulfilled' && Array.isArray(authSourcesRes.value)) {
      for (const src of authSourcesRes.value) {
        const srcId = String(src?.id || '').trim();
        if (srcId && !authSourceMap.has(srcId)) {
          authSourceMap.set(srcId, {
            id: srcId,
            name: String(src?.name || srcId),
          });
        }
      }
    }

    const authSourceOptions: ReportFilterOption[] = Array.from(authSourceMap.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((item) => ({
        label: item.name,
        value: item.id,
        badge: item.profileName && item.profileName !== item.name ? `Profile: ${item.profileName}` : 'Auth Source',
        description: `Source ID: ${item.id}`,
      }));

    // 2. Build dynamic Identity Attribute columns from `/identity-attributes/v1` + sample identities
    const attrColumnsMap = new Map<string, ReportColumnDefinition>();

    if (idAttrsRes.status === 'fulfilled' && Array.isArray(idAttrsRes.value)) {
      for (const attr of idAttrsRes.value) {
        const attrName = String(attr?.name || '').trim();
        if (!attrName) continue;
        const key = `attributes.${attrName}`;
        const isStandard = Boolean(attr?.standard);
        const label = cleanDisplayLabel(attrName, attr?.displayName);
        attrColumnsMap.set(key, {
          key,
          label: `${label} (${attrName})`,
          group: isStandard ? 'Standard Identity Attributes' : 'Custom Identity Attributes',
          defaultSelected: DEFAULT_SELECTED_ATTR_KEYS.has(key),
          description: `${isStandard ? 'Standard' : 'Custom'} identity attribute (${attr?.type || 'string'})`,
        });
      }
    }

    if (sampleSearchRes.status === 'fulfilled' && Array.isArray(sampleSearchRes.value)) {
      for (const sample of sampleSearchRes.value) {
        if (sample?.attributes && typeof sample.attributes === 'object') {
          for (const attrKey of Object.keys(sample.attributes)) {
            const key = `attributes.${attrKey}`;
            if (!attrColumnsMap.has(key)) {
              attrColumnsMap.set(key, {
                key,
                label: `${cleanDisplayLabel(attrKey)} (${attrKey})`,
                group: 'Custom Identity Attributes',
                defaultSelected: DEFAULT_SELECTED_ATTR_KEYS.has(key),
                description: `Discovered on tenant identity attributes`,
              });
            }
          }
        }
      }
    }

    const sortedAttrColumns = Array.from(attrColumnsMap.values()).sort((a, b) => {
      if (a.group !== b.group) return a.group.localeCompare(b.group);
      return a.label.localeCompare(b.label);
    });

    return {
      filters: [
        {
          key: 'authSourceIds',
          label: 'Authoritative Source (Multi-Select)',
          type: 'multiselect',
          description:
            'Filter identities by one or more Authoritative Sources (or leave empty to pull from all Authoritative Sources).',
          placeholder: 'All Authoritative Sources...',
          options: authSourceOptions,
          defaultValue: [],
        },
        {
          key: 'lifecycleState',
          label: 'Lifecycle State Filter',
          type: 'select',
          options: [
            { label: 'All Lifecycle States', value: 'ALL' },
            { label: 'Active (active)', value: 'active' },
            { label: 'Inactive (inactive)', value: 'inactive' },
            { label: 'Pre-Hire (prehire)', value: 'prehire' },
            { label: 'Terminated (terminated)', value: 'terminated' },
          ],
          defaultValue: 'ALL',
        },
        {
          key: 'populationFilter',
          label: 'Identity Population Filter',
          type: 'select',
          options: [
            { label: 'All Identities', value: 'ALL' },
            { label: 'Managers Only (isManager = true)', value: 'MANAGERS_ONLY' },
            { label: 'Identities With Assigned Roles (roleCount > 0)', value: 'WITH_ROLES' },
            { label: 'Active Accounts / Non-Inactive Only', value: 'ACTIVE_ONLY' },
          ],
          defaultValue: 'ALL',
        },
        {
          key: 'maxIdentities',
          label: 'Max Identities to Pull',
          type: 'select',
          options: [
            { label: 'All Identities (No Limit)', value: 'ALL' },
            { label: '250 Identities (Fast Preview)', value: '250' },
            { label: '500 Identities', value: '500' },
            { label: '1,000 Identities', value: '1000' },
            { label: '2,500 Identities', value: '2500' },
          ],
          defaultValue: 'ALL',
        },
        {
          key: 'searchKeyword',
          label: 'Name / Email / Department Search',
          type: 'text',
          placeholder: 'Optional keyword filter (e.g. name, email, department, location)...',
          defaultValue: '',
        },
      ],
      availableColumns: [...CORE_IDENTITY_COLUMNS, ...sortedAttrColumns],
      defaultFilters: {
        authSourceIds: [],
        lifecycleState: 'ALL',
        populationFilter: 'ALL',
        maxIdentities: 'ALL',
        searchKeyword: '',
      },
      notes: `Discovered ${authSourceOptions.length} authoritative source(s) and ${sortedAttrColumns.length} selectable identity attribute(s).`,
    };
  },

  async run(ctx: ReportExecutionContext, params: ReportRunParams): Promise<ReportExecutionResult> {
    const selectedAuthSources: string[] = Array.isArray(params.filters['authSourceIds'])
      ? params.filters['authSourceIds']
      : [];
    const lifecycleState = String(params.filters['lifecycleState'] || 'ALL');
    const populationFilter = String(params.filters['populationFilter'] || 'ALL');
    const maxIdentitiesRaw = String(params.filters['maxIdentities'] || 'ALL').toUpperCase();
    const maxIdentities =
      maxIdentitiesRaw === 'ALL'
        ? Number.MAX_SAFE_INTEGER
        : parseInt(maxIdentitiesRaw, 10) || Number.MAX_SAFE_INTEGER;
    const searchKeyword = String(params.filters['searchKeyword'] || '').trim();

    ctx.reportProgress('Loading authoritative source mappings...', 8, 0);

    // Build source ID -> Name & Profile Name lookup
    const authSourceLookup = new Map<string, { name: string; profileName: string }>();
    try {
      const profiles = await ctx.plugin.get<any[]>('/identity-profiles/v1?limit=250');
      if (Array.isArray(profiles)) {
        for (const p of profiles) {
          const sid = String(p?.authoritativeSource?.id || '');
          if (sid) {
            authSourceLookup.set(sid, {
              name: String(p?.authoritativeSource?.name || p?.name || sid),
              profileName: String(p?.name || ''),
            });
          }
        }
      }
    } catch {
      // ignore
    }

    const rawIdentities: any[] = [];
    const pageSize = 250;
    const warnings: string[] = [];

    // Build Elasticsearch query for /search/v1
    const queryClauses: string[] = [];
    if (selectedAuthSources.length > 0) {
      const quotedIds = selectedAuthSources.map((id) => `"${id}"`).join(' OR ');
      queryClauses.push(`(source.id:(${quotedIds}) OR attributes.cloudAuthoritativeSource:(${quotedIds}))`);
    }
    if (lifecycleState !== 'ALL') {
      queryClauses.push(`attributes.cloudLifecycleState:"${lifecycleState}"`);
    }
    if (populationFilter === 'MANAGERS_ONLY') {
      queryClauses.push('isManager:true');
    } else if (populationFilter === 'WITH_ROLES') {
      queryClauses.push('roleCount:>0');
    } else if (populationFilter === 'ACTIVE_ONLY') {
      queryClauses.push('inactive:false');
    }
    if (searchKeyword) {
      queryClauses.push(`*${searchKeyword.replace(/["\\]/g, '')}*`);
    }

    const queryString = queryClauses.length > 0 ? queryClauses.join(' AND ') : '*';

    let usedFallbackEndpoint = false;
    let offset = 0;
    let searchAfterCursor: string[] | null = null;
    let expectedTotal: number | undefined;

    while (rawIdentities.length < maxIdentities) {
      const limit = Math.min(pageSize, maxIdentities - rawIdentities.length);
      const denominator = expectedTotal || (maxIdentities < 100000 ? maxIdentities : rawIdentities.length + pageSize);
      const pct = Math.min(90, 15 + Math.round((rawIdentities.length / Math.max(denominator, 1)) * 75));
      ctx.reportProgress(
        `Fetching identities (${rawIdentities.length}${expectedTotal ? ' / ' + expectedTotal : ''} loaded)...`,
        pct,
        rawIdentities.length
      );

      try {
        const searchPayload: Record<string, any> = {
          indices: ['identities'],
          query: { query: queryString },
          sort: ['id'],
        };
        if (searchAfterCursor) {
          searchPayload['searchAfter'] = searchAfterCursor;
        }

        const searchUrl: string = searchAfterCursor
          ? `/search/v1?limit=${limit}&count=true`
          : `/search/v1?limit=${limit}&offset=0&count=true`;

        const res: { data: any[]; headers: Headers; totalCount?: number } =
          await ctx.plugin.postWithResponse<any[]>(searchUrl, searchPayload);
        if (res.totalCount !== undefined && expectedTotal === undefined) {
          expectedTotal = res.totalCount;
        }
        const items: any[] = Array.isArray(res.data) ? res.data : [];
        if (items.length === 0) break;
        rawIdentities.push(...items);
        offset += items.length;
        const lastId: unknown = items[items.length - 1]?.id;
        if (lastId) {
          searchAfterCursor = [String(lastId)];
        }
        if (items.length < limit) break;
      } catch (err: any) {
        // Fallback to GET /identities/v1 if /search/v1 fails
        usedFallbackEndpoint = true;
        try {
          const fallbackPage = await ctx.plugin.get<any[]>(
            `/identities/v1?limit=${limit}&offset=${offset}`
          );
          const items = Array.isArray(fallbackPage) ? fallbackPage : [];
          if (items.length === 0) break;
          rawIdentities.push(...items);
          offset += items.length;
          if (items.length < limit) break;
        } catch (fallbackErr: any) {
          warnings.push(`Identity fetch error: ${fallbackErr?.message || err?.message}`);
          break;
        }
      }
    }

    ctx.reportProgress('Mapping identity attributes and columns...', 92, rawIdentities.length);

    const authFilterSet = new Set(selectedAuthSources);
    const lowerKeyword = searchKeyword.toLowerCase();
    const rows: Record<string, any>[] = [];

    for (const idObj of rawIdentities) {
      const attrs = idObj.attributes && typeof idObj.attributes === 'object' ? idObj.attributes : {};
      const authSourceId = String(
        idObj.source?.id || attrs.cloudAuthoritativeSource || ''
      );
      const lookup = authSourceLookup.get(authSourceId);
      const authSourceName = String(
        idObj.source?.name || lookup?.name || authSourceId || 'Unknown'
      );
      const identityProfileName = String(
        idObj.identityProfile?.name || lookup?.profileName || ''
      );
      const lcs = String(
        attrs.cloudLifecycleState || idObj.lifecycleState?.stateName || ''
      );

      // If fallback endpoint was used, apply filters client-side
      if (usedFallbackEndpoint) {
        if (authFilterSet.size > 0 && !authFilterSet.has(authSourceId)) continue;
        if (lifecycleState !== 'ALL' && lcs.toLowerCase() !== lifecycleState.toLowerCase()) continue;
        if (populationFilter === 'MANAGERS_ONLY' && !idObj.isManager) continue;
        if (lowerKeyword) {
          const blob = JSON.stringify({
            name: idObj.name || idObj.alias,
            displayName: idObj.displayName || attrs.displayName,
            email: idObj.email || idObj.emailAddress,
            department: attrs.department,
          }).toLowerCase();
          if (!blob.includes(lowerKeyword)) continue;
        }
      }

      const row: Record<string, any> = {
        id: idObj.id ?? '',
        name: idObj.name ?? idObj.alias ?? attrs.uid ?? '',
        displayName: idObj.displayName ?? attrs.displayName ?? idObj.name ?? idObj.alias ?? '',
        email: idObj.email ?? idObj.emailAddress ?? attrs.email ?? '',
        authSourceId,
        authSourceName,
        identityProfileName,
        cloudLifecycleState: lcs,
        status: idObj.status ?? idObj.identityStatus ?? attrs.cloudStatus ?? '',
        managerName: idObj.manager?.displayName ?? idObj.manager?.name ?? idObj.managerRef?.name ?? '',
        isManager: Boolean(idObj.isManager),
        inactive: Boolean(idObj.inactive),
        accessCount: Number(idObj.accessCount ?? 0),
        roleCount: Number(idObj.roleCount ?? 0),
        accessProfileCount: Number(idObj.accessProfileCount ?? 0),
        entitlementCount: Number(idObj.entitlementCount ?? 0),
        _raw: idObj,
      };

      for (const [k, v] of Object.entries(attrs)) {
        row[`attributes.${k}`] =
          Array.isArray(v)
            ? v.join('; ')
            : v !== null && typeof v === 'object'
            ? JSON.stringify(v)
            : v ?? '';
      }

      rows.push(row);
    }

    const uniqueAuthSources = new Set(rows.map((r) => r['authSourceName']).filter(Boolean)).size;
    const activeLcsCount = rows.filter(
      (r) => String(r['cloudLifecycleState'] || '').toLowerCase() === 'active'
    ).length;
    const managersCount = rows.filter((r) => r['isManager']).length;

    ctx.reportProgress('Identity Directory Report complete.', 100, rows.length);

    return {
      rows,
      totalCount: rows.length,
      warnings: warnings.length > 0 ? warnings : undefined,
      summaryMetrics: [
        {
          label: 'Total Identities',
          value: rows.length,
          icon: 'pi pi-users',
          tone: 'primary',
          subtext: `From ${uniqueAuthSources} authoritative source(s)`,
        },
        {
          label: 'Active Lifecycle State',
          value: activeLcsCount,
          icon: 'pi pi-check-circle',
          tone: 'success',
          subtext: rows.length ? `${Math.round((activeLcsCount / rows.length) * 100)}% active` : '0%',
        },
        {
          label: 'People Managers',
          value: managersCount,
          icon: 'pi pi-sitemap',
          tone: 'info',
          subtext: 'Identities with direct reports',
        },
        {
          label: 'Selected Columns',
          value: params.selectedColumns.length,
          icon: 'pi pi-sliders-h',
          tone: 'warn',
          subtext: 'Included in view & CSV export',
        },
      ],
    };
  },
};

export default IdentityDirectoryExportReport;
