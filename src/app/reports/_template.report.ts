/**
 * ============================================================================
 * SailPoint ISC Modular Report Template (`_template.report.ts`)
 * ============================================================================
 * HOW TO ADD A NEW REPORT TO THE REPORT CENTER:
 *
 * 1. Copy this file into `src/app/reports/<your-report-name>.report.ts`
 *    (Make sure the filename does NOT start with `_` and ends with `.report.ts`).
 *
 * 2. Customize the `id`, `name`, `description`, `category`, `icon`,
 *    `loadMetadata()`, and `run()` methods below.
 *
 * 3. Run `npm start` or `npm run build`.
 *    The pre-build auto-discovery script (`scripts/discover-reports.mjs`)
 *    automatically scans `src/app/reports/*.report.ts` and registers your new
 *    report in the UI — zero manual wiring or routing edits needed!
 * ============================================================================
 */

import {
  ReportColumnDefinition,
  ReportDynamicMetadata,
  ReportExecutionContext,
  ReportExecutionResult,
  ReportPluginModule,
  ReportRunParams,
} from '@core';

export const CustomStarterReport: ReportPluginModule = {
  id: 'custom-starter-report',
  name: 'Custom Starter Report Template',
  description:
    'Template demonstrating how to build a drop-in modular report with dynamic tenant filters, selectable columns, and paginated SailPoint V1 API execution.',
  category: 'Custom',
  icon: 'pi pi-file-export',
  version: '1.0.0',
  author: 'Your Name / Team',
  tags: ['Template', 'Custom', 'Universal'],
  endpointsUsed: ['GET /sources/v1'],

  /**
   * 1. Define dynamic filters and selectable columns for your report.
   *    You can call `ctx.plugin.get(...)` or `ctx.plugin.post(...)` here to
   *    populate dropdowns directly from the connected SailPoint tenant.
   */
  async loadMetadata(ctx: ReportExecutionContext): Promise<ReportDynamicMetadata> {
    const columns: ReportColumnDefinition[] = [
      { key: 'id', label: 'Object ID', group: 'Core Fields', defaultSelected: true },
      { key: 'name', label: 'Name', group: 'Core Fields', defaultSelected: true },
      { key: 'description', label: 'Description', group: 'Core Fields', defaultSelected: true },
      { key: 'type', label: 'Type', group: 'Core Fields', defaultSelected: true },
      { key: 'authoritative', label: 'Authoritative', group: 'Core Fields', defaultSelected: true, type: 'boolean' },
      { key: 'ownerName', label: 'Owner Name', group: 'Ownership', defaultSelected: true },
      { key: 'created', label: 'Created Date', group: 'Timestamps', defaultSelected: true, type: 'date' },
      { key: 'modified', label: 'Modified Date', group: 'Timestamps', defaultSelected: false, type: 'date' },
    ];

    return {
      filters: [
        {
          key: 'nameSearch',
          label: 'Name Contains',
          type: 'text',
          placeholder: 'Optional keyword filter...',
          defaultValue: '',
        },
        {
          key: 'authoritativeOnly',
          label: 'Source Classification',
          type: 'select',
          options: [
            { label: 'All Sources', value: 'ALL' },
            { label: 'Authoritative Only', value: 'TRUE' },
            { label: 'Non-Authoritative Only', value: 'FALSE' },
          ],
          defaultValue: 'ALL',
        },
      ],
      availableColumns: columns,
      defaultFilters: {
        nameSearch: '',
        authoritativeOnly: 'ALL',
      },
    };
  },

  /**
   * 2. Execute the report against the live SailPoint ISC tenant.
   *    Use `ctx.reportProgress(message, percent, rowCount)` to update the UI progress bar.
   */
  async run(ctx: ReportExecutionContext, params: ReportRunParams): Promise<ReportExecutionResult> {
    ctx.reportProgress('Fetching objects from SailPoint tenant...', 20, 0);

    const rawSources = await ctx.plugin.get<any[]>('/sources/v1?limit=250&sorters=name');
    const sources = Array.isArray(rawSources) ? rawSources : [];

    const nameSearch = String(params.filters['nameSearch'] || '').trim().toLowerCase();
    const authFilter = String(params.filters['authoritativeOnly'] || 'ALL');

    const filtered = sources.filter((src) => {
      if (nameSearch && !String(src.name || '').toLowerCase().includes(nameSearch)) {
        return false;
      }
      if (authFilter === 'TRUE' && !src.authoritative) return false;
      if (authFilter === 'FALSE' && src.authoritative) return false;
      return true;
    });

    const rows = filtered.map((src) => ({
      id: src.id ?? '',
      name: src.name ?? '',
      description: src.description ?? '',
      type: src.type ?? '',
      authoritative: Boolean(src.authoritative),
      ownerName: src.owner?.name ?? '',
      created: src.created ?? '',
      modified: src.modified ?? '',
    }));

    ctx.reportProgress('Report complete.', 100, rows.length);

    return {
      rows,
      totalCount: rows.length,
      summaryMetrics: [
        { label: 'Total Records', value: rows.length, icon: 'pi pi-database', tone: 'primary' },
        {
          label: 'Authoritative',
          value: rows.filter((r) => r.authoritative).length,
          icon: 'pi pi-check-circle',
          tone: 'success',
        },
      ],
    };
  },
};

export default CustomStarterReport;
