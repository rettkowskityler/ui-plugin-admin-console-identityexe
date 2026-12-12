import {
  ReportArtifactFile,
  ReportColumnDefinition,
  ReportDynamicMetadata,
  ReportExecutionContext,
  ReportExecutionResult,
  ReportFilterOption,
  ReportPluginModule,
  ReportRunParams,
} from '@core';

const ALL_CAMPAIGN_STATUSES = [
  'ACTIVE',
  'STAGED',
  'COMPLETED',
  'PENDING',
  'ACTIVATING',
  'COMPLETING',
  'CANCELING',
  'ARCHIVED',
  'ERROR',
];

const ALL_CAMPAIGN_TYPES = [
  { label: 'Search Campaign (SEARCH)', value: 'SEARCH' },
  { label: 'Manager Campaign (MANAGER)', value: 'MANAGER' },
  { label: 'Source Owner Campaign (SOURCE_OWNER)', value: 'SOURCE_OWNER' },
  { label: 'Role Composition Campaign (ROLE_COMPOSITION)', value: 'ROLE_COMPOSITION' },
  { label: 'Machine Account Campaign (MACHINE_ACCOUNT)', value: 'MACHINE_ACCOUNT' },
];

/**
 * Columns matching SailPoint ISC's official Campaign Status Report CSV export
 * (covering both Access Review campaigns and Role Composition campaigns).
 */
const CERTIFICATION_EXPORT_COLUMNS: ReportColumnDefinition[] = [
  // Core Campaign Status Report CSV Columns (Selected by Default)
  {
    key: 'Campaign Name',
    label: 'Campaign Name',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Campaign Name column from the Campaign Status Report CSV',
  },
  {
    key: 'reviewName',
    label: 'Access / Role Review',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Access Review or Role Review name from the Campaign Status Report CSV',
  },
  {
    key: 'Reviewer',
    label: 'Reviewer',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Assigned reviewer from the Campaign Status Report CSV',
  },
  {
    key: 'targetSubject',
    label: 'Identity / Role Name',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Reviewed Identity or Role Name being certified',
  },
  {
    key: 'Type',
    label: 'Type',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    type: 'badge',
    description: 'Review item type (Access Profile, Entitlement, Role, Role Criteria, Description, Account)',
  },
  {
    key: 'Access Content',
    label: 'Access Content',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Specific Entitlement, Access Profile, Role, or Criteria item in the campaign',
  },
  {
    key: 'Decision Made',
    label: 'Decision Made',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    type: 'badge',
    description: 'Review state of the item (Open, Approved, Revoked, etc.)',
  },
  {
    key: 'Decision',
    label: 'Decision',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    type: 'badge',
    description: 'Certification decision taken on the item (Approve, Revoke, Mitigate, Blank if Open)',
  },
  {
    key: 'sourceOrOwner',
    label: 'Source / Role Owner',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Source name, Source Owner, or Role Owner for the certified item',
  },
  {
    key: 'itemDescription',
    label: 'Description / Role Description',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Entitlement/Access Profile description or Role Description',
  },
  {
    key: 'Membership Criteria',
    label: 'Membership Criteria',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Role membership criteria or rule expression from the status report',
  },
  {
    key: 'Decision Comments',
    label: 'Decision Comments',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Reviewer comments on the decision',
  },
  {
    key: 'Decision Maker',
    label: 'Decision Maker',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'User who made the certification decision',
  },
  {
    key: 'Decision Date',
    label: 'Decision Date',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Timestamp when the decision was recorded',
  },
  {
    key: 'Revoke Completed',
    label: 'Revoke Completed',
    group: 'Campaign Status Report (Core)',
    defaultSelected: true,
    description: 'Whether revocation provisioning has completed',
  },

  // Standard Access Review CSV Columns (Identity, Source, Entitlements)
  {
    key: 'Access Review',
    label: 'Access Review (Raw CSV)',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'First Name',
    label: 'First Name',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Last Name',
    label: 'Last Name',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Identity',
    label: 'Identity',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Lifecycle State',
    label: 'Lifecycle State',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Employee Number',
    label: 'Employee Number',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Manager',
    label: 'Manager',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Department',
    label: 'Department',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Job Title',
    label: 'Job Title',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Source',
    label: 'Source',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Account Name',
    label: 'Account Name',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Access Profile',
    label: 'Access Profile',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Role',
    label: 'Role',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Entitlement',
    label: 'Entitlement',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Signed Off Date',
    label: 'Signed Off Date',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Recommendation',
    label: 'Recommendation',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Recommendation Reasons',
    label: 'Recommendation Reasons',
    group: 'Access Review CSV Columns',
    defaultSelected: false,
  },

  // Role Composition CSV Columns
  {
    key: 'Role Review',
    label: 'Role Review (Raw CSV)',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Source Owner',
    label: 'Source Owner',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Role Name',
    label: 'Role Name',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Role Owner',
    label: 'Role Owner',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Role Description',
    label: 'Role Description',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Role Configuration',
    label: 'Role Configuration',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },
  {
    key: 'Comments',
    label: 'Comments',
    group: 'Role Composition CSV Columns',
    defaultSelected: false,
  },

  // Optional Campaign Filter Context Columns (Unchecked by default so export is pure Status Report items)
  {
    key: 'campaignStatus',
    label: 'Campaign Status',
    group: 'Campaign Metadata (Optional)',
    defaultSelected: false,
    type: 'badge',
  },
  {
    key: 'campaignType',
    label: 'Campaign Type',
    group: 'Campaign Metadata (Optional)',
    defaultSelected: false,
    type: 'badge',
  },
  {
    key: 'campaignCreated',
    label: 'Campaign Start / Created Date',
    group: 'Campaign Metadata (Optional)',
    defaultSelected: false,
    type: 'date',
  },
  {
    key: 'campaignDeadline',
    label: 'Campaign End / Deadline Date',
    group: 'Campaign Metadata (Optional)',
    defaultSelected: false,
    type: 'date',
  },
  {
    key: 'campaignId',
    label: 'Campaign ID',
    group: 'Campaign Metadata (Optional)',
    defaultSelected: false,
  },
];

/**
 * RFC 4180 CSV parser that handles quoted fields, escaped quotes (`""`), and newlines inside quotes.
 */
function parseCsvToObjects(csvText: string): Array<Record<string, string>> {
  if (!csvText || !csvText.trim() || csvText.trim().startsWith('<')) return [];
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const nextCh = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && nextCh === '"') {
        currentCell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentCell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        currentRow.push(currentCell.trim());
        currentCell = '';
      } else if (ch === '\r' && nextCh === '\n') {
        currentRow.push(currentCell.trim());
        if (currentRow.some((c) => c !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentCell = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        currentRow.push(currentCell.trim());
        if (currentRow.some((c) => c !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentCell = '';
      } else {
        currentCell += ch;
      }
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((c) => c !== '')) {
      rows.push(currentRow);
    }
  }

  if (rows.length < 2) return [];
  const headers = rows[0];
  const result: Array<Record<string, string>> = [];

  for (let r = 1; r < rows.length; r++) {
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c] || `col_${c}`;
      obj[h] = rows[r][c] ?? '';
    }
    result.push(obj);
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const CertificationsCampaignExportReport: ReportPluginModule = {
  id: 'certifications-campaign-export',
  name: 'Certifications Campaign Status Export',
  description:
    'Exports all certification line-items from the official SailPoint Campaign Status Report CSV across matching campaigns, with filters for Campaign Status (ACTIVE, STAGED, COMPLETED, etc.), Start Date / End Date ranges, Campaign Type, and Item Decision state.',
  category: 'Governance & Certifications',
  icon: 'pi pi-verified',
  version: '1.3.0',
  author: 'Administrator Console',
  tags: ['Certifications', 'Campaign Status Report', 'Line Items', 'Governance', 'Date Range', 'Universal'],
  endpointsUsed: [
    'GET /campaigns/v1?detail=FULL',
    'GET /campaigns/v1/{id}/reports',
    'POST /campaigns/v1/{id}/run-report/CAMPAIGN_STATUS_REPORT',
    'GET /reports/v1/{taskResultId}?fileFormat=CSV',
  ],

  async loadMetadata(ctx: ReportExecutionContext): Promise<ReportDynamicMetadata> {
    let campaigns: any[] = [];
    try {
      const res = await ctx.plugin.get<any[]>('/campaigns/v1?detail=FULL&limit=250');
      campaigns = Array.isArray(res) ? res : [];
    } catch {
      campaigns = [];
    }

    const statusCounts = new Map<string, number>();
    for (const c of campaigns) {
      const st = String(c.status || 'UNKNOWN').toUpperCase();
      statusCounts.set(st, (statusCounts.get(st) || 0) + 1);
    }

    const statusOptions: ReportFilterOption[] = ALL_CAMPAIGN_STATUSES.map((status) => {
      const count = statusCounts.get(status) || 0;
      return {
        label: `${status}`,
        value: status,
        badge: `${count} in tenant`,
        count,
      };
    });

    const existingStatuses = ALL_CAMPAIGN_STATUSES.filter((s) => (statusCounts.get(s) || 0) > 0);
    const defaultStatuses =
      existingStatuses.length > 0 ? existingStatuses : ['ACTIVE', 'STAGED', 'COMPLETED'];

    return {
      filters: [
        {
          key: 'statuses',
          label: 'Campaign Statuses to Include',
          type: 'multiselect',
          description:
            'Select which campaign statuses (ACTIVE, STAGED, COMPLETED, PENDING, etc.) to pull Campaign Status Report items from.',
          placeholder: 'All campaign statuses...',
          options: statusOptions,
          defaultValue: defaultStatuses,
        },
        {
          key: 'startDate',
          label: 'Start Date (From)',
          type: 'date',
          description: 'Include campaigns on or after this start date (leave blank for all dates).',
          defaultValue: '',
        },
        {
          key: 'endDate',
          label: 'End Date (To)',
          type: 'date',
          description: 'Include campaigns on or before this end date (leave blank for all dates).',
          defaultValue: '',
        },
        {
          key: 'dateFilterField',
          label: 'Date Range Filter Target',
          type: 'select',
          description: 'Choose which campaign date field is compared against Start Date and End Date.',
          options: [
            { label: 'Campaign Created / Start Date within [Start Date .. End Date]', value: 'CREATED' },
            { label: 'Campaign Deadline / End Date within [Start Date .. End Date]', value: 'DEADLINE' },
            { label: 'Active Window Overlap (Created >= Start & Deadline <= End)', value: 'WINDOW' },
          ],
          defaultValue: 'CREATED',
        },
        {
          key: 'campaignTypes',
          label: 'Campaign Types',
          type: 'multiselect',
          placeholder: 'All campaign types...',
          options: ALL_CAMPAIGN_TYPES,
          defaultValue: [],
        },
        {
          key: 'decisionFilter',
          label: 'Item Decision State Filter',
          type: 'select',
          description: 'Filter exported Campaign Status Report line-items by review decision state.',
          options: [
            { label: 'All Campaign Status Report Items', value: 'ALL' },
            { label: 'Open / Undecided Items Only', value: 'OPEN' },
            { label: 'Approved / Signed-Off Items Only', value: 'APPROVED' },
            { label: 'Revoked Items Only', value: 'REVOKED' },
          ],
          defaultValue: 'ALL',
        },
      ],
      availableColumns: CERTIFICATION_EXPORT_COLUMNS,
      defaultFilters: {
        statuses: defaultStatuses,
        startDate: '',
        endDate: '',
        dateFilterField: 'CREATED',
        campaignTypes: [],
        decisionFilter: 'ALL',
      },
      notes: `Discovered ${campaigns.length} certification campaign(s) in tenant.`,
    };
  },

  async run(ctx: ReportExecutionContext, params: ReportRunParams): Promise<ReportExecutionResult> {
    const selectedStatuses: string[] = Array.isArray(params.filters['statuses'])
      ? params.filters['statuses'].map((s: string) => String(s).toUpperCase())
      : [];
    const selectedTypes: string[] = Array.isArray(params.filters['campaignTypes'])
      ? params.filters['campaignTypes'].map((t: string) => String(t).toUpperCase())
      : [];
    const startDateStr = String(params.filters['startDate'] || '').trim();
    const endDateStr = String(params.filters['endDate'] || '').trim();
    const dateFilterField = String(params.filters['dateFilterField'] || 'CREATED');
    const decisionFilter = String(params.filters['decisionFilter'] || 'ALL').toUpperCase();

    const startTimeMs = startDateStr ? new Date(`${startDateStr}T00:00:00.000Z`).getTime() : null;
    const endTimeMs = endDateStr ? new Date(`${endDateStr}T23:59:59.999Z`).getTime() : null;

    ctx.reportProgress('Fetching certification campaigns from tenant...', 8, 0);

    const allCampaigns: any[] = [];
    const limit = 250;
    let offset = 0;

    while (true) {
      const page = await ctx.plugin.get<any[]>(
        `/campaigns/v1?detail=FULL&limit=${limit}&offset=${offset}`
      );
      const items = Array.isArray(page) ? page : [];
      allCampaigns.push(...items);
      if (items.length < limit) break;
      offset += items.length;
    }

    // 1. Filter campaigns by status, type, and start/end dates
    const matchedCampaigns = allCampaigns.filter((camp) => {
      const status = String(camp.status || '').toUpperCase();
      const type = String(camp.type || '').toUpperCase();

      if (selectedStatuses.length > 0 && !selectedStatuses.includes(status)) {
        return false;
      }
      if (selectedTypes.length > 0 && !selectedTypes.includes(type)) {
        return false;
      }

      const createdMs = camp.created ? new Date(camp.created).getTime() : null;
      const deadlineMs = camp.deadline ? new Date(camp.deadline).getTime() : null;

      if (startTimeMs !== null && !isNaN(startTimeMs)) {
        if (dateFilterField === 'CREATED' && createdMs !== null && createdMs < startTimeMs) {
          return false;
        }
        if (dateFilterField === 'DEADLINE' && deadlineMs !== null && deadlineMs < startTimeMs) {
          return false;
        }
        if (dateFilterField === 'WINDOW' && createdMs !== null && createdMs < startTimeMs) {
          return false;
        }
      }

      if (endTimeMs !== null && !isNaN(endTimeMs)) {
        if (dateFilterField === 'CREATED' && createdMs !== null && createdMs > endTimeMs) {
          return false;
        }
        if (dateFilterField === 'DEADLINE' && deadlineMs !== null && deadlineMs > endTimeMs) {
          return false;
        }
        if (dateFilterField === 'WINDOW' && deadlineMs !== null && deadlineMs > endTimeMs) {
          return false;
        }
      }

      return true;
    });

    const rows: Record<string, any>[] = [];
    const artifacts: ReportArtifactFile[] = [];
    const warnings: string[] = [];
    const skippedEmptyCampaignNames: string[] = [];
    let campaignsWithItemsCount = 0;

    // 2. For each matching campaign, trigger/fetch its official CAMPAIGN_STATUS_REPORT CSV and extract all items
    for (let i = 0; i < matchedCampaigns.length; i++) {
      const camp = matchedCampaigns[i];
      const campId = String(camp.id || '');
      const campName = String(camp.name || campId);
      const totalCerts = Number(camp.totalCertifications ?? 0);

      const progressPct = 15 + Math.round(((i + 1) / Math.max(matchedCampaigns.length, 1)) * 80);
      ctx.reportProgress(
        `Extracting Campaign Status Report items for "${campName}" (${i + 1}/${matchedCampaigns.length})...`,
        progressPct,
        rows.length
      );

      if (totalCerts === 0) {
        skippedEmptyCampaignNames.push(campName);
        continue;
      }

      try {
        let repList = await ctx.plugin.get<any[]>(
          `/campaigns/v1/${encodeURIComponent(campId)}/reports`
        );
        let reports = Array.isArray(repList) ? repList : [];
        let statusReport = reports.find((r) => r.reportType === 'CAMPAIGN_STATUS_REPORT');

        // If the Campaign Status Report hasn't been generated yet, trigger it via POST /run-report/CAMPAIGN_STATUS_REPORT
        if (!statusReport || statusReport.status === 'NOT_GENERATED' || !statusReport.id) {
          ctx.reportProgress(
            `Triggering Campaign Status Report generation for "${campName}"...`,
            progressPct,
            rows.length
          );
          try {
            await ctx.plugin.post(
              `/campaigns/v1/${encodeURIComponent(campId)}/run-report/CAMPAIGN_STATUS_REPORT`,
              {}
            );
          } catch {
            // Ignore if already running
          }

          // Poll up to 8 times (12 seconds) for status === 'SUCCESS'
          for (let attempt = 0; attempt < 8; attempt++) {
            await sleep(1500);
            repList = await ctx.plugin.get<any[]>(
              `/campaigns/v1/${encodeURIComponent(campId)}/reports`
            );
            reports = Array.isArray(repList) ? repList : [];
            statusReport = reports.find((r) => r.reportType === 'CAMPAIGN_STATUS_REPORT');
            if (statusReport?.status === 'SUCCESS' && statusReport?.id) {
              break;
            }
          }
        } else if (statusReport.status === 'PENDING') {
          for (let attempt = 0; attempt < 6; attempt++) {
            await sleep(1500);
            repList = await ctx.plugin.get<any[]>(
              `/campaigns/v1/${encodeURIComponent(campId)}/reports`
            );
            reports = Array.isArray(repList) ? repList : [];
            statusReport = reports.find((r) => r.reportType === 'CAMPAIGN_STATUS_REPORT');
            if (statusReport?.status === 'SUCCESS' && statusReport?.id) {
              break;
            }
          }
        }

        const taskResultId = statusReport?.id;
        if (!taskResultId) {
          warnings.push(`Campaign "${campName}" status report is still generating or unavailable.`);
          continue;
        }

        const csvContent = await ctx.plugin.getText(
          `/reports/v1/${encodeURIComponent(taskResultId)}?fileFormat=CSV`,
          'application/csv'
        );
        const parsedRows = parseCsvToObjects(csvContent);

        if (parsedRows.length === 0) {
          skippedEmptyCampaignNames.push(campName);
          continue;
        }

        campaignsWithItemsCount++;
        artifacts.push({
          id: taskResultId,
          name: `${campName.replace(/[^a-zA-Z0-9_-]/g, '_')}_Campaign_Status_Report.csv`,
          description: `Official SailPoint Campaign Status Report CSV for "${campName}" (${parsedRows.length} items)`,
          mimeType: 'text/csv',
          content: csvContent,
          rowCount: parsedRows.length,
        });

        for (const csvRow of parsedRows) {
          const decisionMadeVal = String(
            csvRow['Decision Made'] || csvRow['Decision'] || csvRow['Status'] || 'Open'
          ).trim();
          const decisionRaw = String(csvRow['Decision'] || '').trim();

          if (decisionFilter !== 'ALL') {
            const combined = `${decisionMadeVal} ${decisionRaw}`.toUpperCase();
            if (decisionFilter === 'OPEN' && !combined.includes('OPEN') && decisionRaw !== '') {
              continue;
            }
            if (
              decisionFilter === 'APPROVED' &&
              !combined.includes('APPROV') &&
              !combined.includes('SIGNED')
            ) {
              continue;
            }
            if (decisionFilter === 'REVOKED' && !combined.includes('REVOK')) {
              continue;
            }
          }

          const fullName = `${csvRow['First Name'] || ''} ${csvRow['Last Name'] || ''}`.trim();
          const targetIdentityOrRole =
            csvRow['Identity'] ||
            csvRow['Role Name'] ||
            fullName ||
            csvRow['Account Name'] ||
            '';

          rows.push({
            // Spread all raw CSV columns directly so every official CSV header maps 1:1
            ...csvRow,

            // Ensure core Campaign Status Report columns are always populated across both Access Review & Role Composition CSVs
            'Campaign Name': csvRow['Campaign Name'] || campName,
            reviewName:
              csvRow['Access Review'] ||
              csvRow['Role Review'] ||
              csvRow['Certification Name'] ||
              campName,
            Reviewer: csvRow['Reviewer'] || csvRow['Source Owner'] || '',
            targetSubject: targetIdentityOrRole,
            Type: csvRow['Type'] || csvRow['Access Type'] || 'Access Item',
            'Access Content':
              csvRow['Access Content'] ||
              csvRow['Entitlement'] ||
              csvRow['Access Profile'] ||
              csvRow['Role'] ||
              csvRow['Role Name'] ||
              '',
            'Decision Made': decisionMadeVal,
            Decision: decisionRaw || '—',
            sourceOrOwner:
              csvRow['Source'] ||
              csvRow['Role Owner'] ||
              csvRow['Source Owner'] ||
              '',
            itemDescription:
              csvRow['Description'] ||
              csvRow['Role Description'] ||
              '',
            'Membership Criteria':
              csvRow['Membership Criteria'] ||
              csvRow['Role Configuration'] ||
              '',
            'Decision Comments':
              csvRow['Decision Comments'] ||
              csvRow['Comments'] ||
              '',
            'Decision Maker': csvRow['Decision Maker'] || '',
            'Decision Date': csvRow['Decision Date'] || csvRow['Signed Off Date'] || '',
            'Revoke Completed': csvRow['Revoke Completed'] || '',

            // Optional campaign filter context fields
            campaignId: campId,
            campaignStatus: camp.status ?? '',
            campaignType: csvRow['Campaign Type'] || camp.type || '',
            campaignCreated: camp.created ?? '',
            campaignDeadline: camp.deadline ?? '',
            _raw: {
              campaignStatusReportItem: csvRow,
              campaign: {
                id: campId,
                name: campName,
                status: camp.status,
                type: camp.type,
                created: camp.created,
                deadline: camp.deadline,
              },
            },
          });
        }
      } catch (err: any) {
        warnings.push(
          `Could not extract Campaign Status Report CSV for "${campName}": ${err?.message || err}`
        );
      }
    }

    if (skippedEmptyCampaignNames.length > 0) {
      warnings.push(
        `Note: ${skippedEmptyCampaignNames.length} matched campaign(s) had 0 certification items generated (${skippedEmptyCampaignNames.join(', ')}) and were excluded so the export contains only actual Campaign Status Report line-items.`
      );
    }

    const openItemsCount = rows.filter(
      (r) => String(r['Decision Made'] || '').toUpperCase() === 'OPEN'
    ).length;
    const decidedItemsCount = rows.length - openItemsCount;

    ctx.reportProgress('Campaign Status Report item extraction complete.', 100, rows.length);

    return {
      rows,
      totalCount: rows.length,
      warnings: warnings.length > 0 ? warnings : undefined,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      summaryMetrics: [
        {
          label: 'Status Report Line-Items',
          value: rows.length,
          icon: 'pi pi-list-check',
          tone: 'primary',
          subtext: `Extracted from ${campaignsWithItemsCount} campaign status report(s)`,
        },
        {
          label: 'Open Review Items',
          value: openItemsCount,
          icon: 'pi pi-clock',
          tone: openItemsCount > 0 ? 'warn' : 'info',
          subtext: 'Items awaiting reviewer decision',
        },
        {
          label: 'Decided / Reviewed Items',
          value: decidedItemsCount,
          icon: 'pi pi-check-circle',
          tone: 'success',
          subtext: 'Approved, revoked, or signed-off items',
        },
        {
          label: 'Matched Campaigns',
          value: `${campaignsWithItemsCount} / ${matchedCampaigns.length}`,
          icon: 'pi pi-verified',
          tone: 'info',
          subtext: `${campaignsWithItemsCount} with items (${skippedEmptyCampaignNames.length} empty skipped)`,
        },
      ],
    };
  },
};

export default CertificationsCampaignExportReport;
