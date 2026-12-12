import { CommonModule } from '@angular/common';
import { Component, EventEmitter, HostListener, OnInit, Output, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ApiLogService,
  ReportArtifactFile,
  ReportCategory,
  ReportColumnDefinition,
  ReportDynamicMetadata,
  ReportExecutionContext,
  ReportExecutionResult,
  ReportFilterField,
  ReportFilterOption,
  ReportPluginModule,
  SailpointPluginService,
  ThemeService,
} from '@core';
import { MessageService } from 'primeng/api';
import { TooltipModule } from 'primeng/tooltip';
import {
  DISCOVERED_REPORTS,
  DISCOVERED_REPORT_FILES,
  REPORT_TEMPLATE_SOURCE_CODE,
} from '../../../reports/_registry.generated';

export type WorkbenchView = 'runner' | 'studio';

interface CustomBlueprintConfig {
  id: string;
  name: string;
  description: string;
  category: ReportCategory;
  icon: string;
  author: string;
  endpoint: string;
  columnsCsv: string;
}

const CUSTOM_REPORTS_STORAGE_KEY = 'isc-report-center-custom-blueprints-v1';

@Component({
  selector: 'app-report-center',
  standalone: true,
  imports: [CommonModule, FormsModule, TooltipModule],
  templateUrl: './report-center.component.html',
  styleUrl: './report-center.component.scss',
})
export class ReportCenterComponent implements OnInit {
  protected readonly plugin = inject(SailpointPluginService);
  protected readonly apiLog = inject(ApiLogService);
  protected readonly themeService = inject(ThemeService);
  private readonly messageService = inject(MessageService);

  @Output() backToExplorer = new EventEmitter<void>();
  @Output() openApiLogs = new EventEmitter<void>();

  // Navigation & layout state
  protected readonly activeView = signal<WorkbenchView>('runner');
  protected readonly sidebarCollapsed = signal<boolean>(false);
  protected readonly configPanelExpanded = signal<boolean>(true);

  // Auto-discovered reports + runtime custom reports
  protected readonly discoveredFiles = signal<string[]>(DISCOVERED_REPORT_FILES);
  protected readonly templateSourceCode = signal<string>(REPORT_TEMPLATE_SOURCE_CODE);
  protected readonly runtimeCustomReports = signal<ReportPluginModule[]>([]);

  protected readonly allReports = computed<ReportPluginModule[]>(() => {
    // Order the 3 core reports in the exact logical order 1 -> 2 -> 3, followed by any additional discovered reports
    const priorityOrder = [
      'multi-source-accounts',
      'certifications-campaign-export',
      'identity-directory-export',
    ];
    const sortedDiscovered = [...DISCOVERED_REPORTS].sort((a, b) => {
      const idxA = priorityOrder.indexOf(a.id);
      const idxB = priorityOrder.indexOf(b.id);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.name.localeCompare(b.name);
    });
    return [...sortedDiscovered, ...this.runtimeCustomReports()];
  });

  // Catalog Sidebar filters
  protected readonly catalogSearch = signal<string>('');
  protected readonly catalogCategory = signal<string>('ALL');

  protected readonly filteredCatalogReports = computed(() => {
    const q = this.catalogSearch().trim().toLowerCase();
    const cat = this.catalogCategory();
    return this.allReports().filter((rep) => {
      if (cat !== 'ALL' && rep.category !== cat) return false;
      if (!q) return true;
      return (
        rep.name.toLowerCase().includes(q) ||
        rep.description.toLowerCase().includes(q) ||
        (rep.fileName && rep.fileName.toLowerCase().includes(q)) ||
        rep.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  });

  // Active Report state
  protected readonly activeReportId = signal<string>('multi-source-accounts');
  protected readonly activeReport = computed<ReportPluginModule | null>(() => {
    const id = this.activeReportId();
    return this.allReports().find((r) => r.id === id) ?? this.allReports()[0] ?? null;
  });

  // Dynamic metadata (filters & available columns) for the active report
  protected readonly loadingMetadata = signal<boolean>(false);
  protected readonly loadingColumns = signal<boolean>(false);
  protected readonly metadataError = signal<string>('');
  protected readonly activeMetadata = signal<ReportDynamicMetadata | null>(null);

  // User's active filter values & selected columns for the current report
  protected readonly filterValues = signal<Record<string, any>>({});
  protected readonly multiselectSearchMap = signal<Record<string, string>>({});
  protected readonly openDropdownKey = signal<string | null>(null);
  protected readonly pageSizeOptions: readonly number[] = [25, 50, 100, 250];
  protected readonly studioCategoryOptions: readonly ReportCategory[] = [
    'Accounts & Sources',
    'Governance & Certifications',
    'Identities & Access',
    'Security & Compliance',
    'Custom',
  ];
  protected readonly selectedColumnKeys = signal<string[]>([]);
  protected readonly columnSearch = signal<string>('');
  protected readonly columnGroupFilter = signal<string>('ALL');

  protected readonly columnGroups = computed<string[]>(() => {
    const cols = this.activeMetadata()?.availableColumns ?? [];
    const groups = Array.from(new Set(cols.map((c) => c.group)));
    return ['ALL', ...groups];
  });

  protected readonly filteredAvailableColumns = computed<ReportColumnDefinition[]>(() => {
    const cols = this.activeMetadata()?.availableColumns ?? [];
    const q = this.columnSearch().trim().toLowerCase();
    const grp = this.columnGroupFilter();

    return cols.filter((col) => {
      if (grp !== 'ALL' && col.group !== grp) return false;
      if (!q) return true;
      return (
        col.label.toLowerCase().includes(q) ||
        col.key.toLowerCase().includes(q) ||
        col.group.toLowerCase().includes(q) ||
        (col.description && col.description.toLowerCase().includes(q))
      );
    });
  });

  protected readonly activeVisibleColumns = computed<ReportColumnDefinition[]>(() => {
    const cols = this.activeMetadata()?.availableColumns ?? [];
    const selectedSet = new Set(this.selectedColumnKeys());
    const matched = cols.filter((c) => selectedSet.has(c.key));
    return matched.length > 0 ? matched : cols.slice(0, 6);
  });

  // Execution state & results
  protected readonly runningReport = signal<boolean>(false);
  protected readonly progressMessage = signal<string>('');
  protected readonly progressPercent = signal<number>(0);
  protected readonly progressRows = signal<number>(0);
  protected readonly runError = signal<string>('');
  protected readonly lastRunTimestamp = signal<Date | null>(null);
  protected readonly executionResult = signal<ReportExecutionResult | null>(null);

  // Table pagination, sorting & quick search
  protected readonly tableSearch = signal<string>('');
  protected readonly sortColumn = signal<string>('');
  protected readonly sortDirection = signal<'asc' | 'desc'>('asc');
  protected readonly pageSize = signal<number>(50);
  protected readonly currentPage = signal<number>(1);

  protected readonly filteredAndSortedRows = computed<Record<string, any>[]>(() => {
    const res = this.executionResult();
    if (!res || !Array.isArray(res.rows)) return [];
    const q = this.tableSearch().trim().toLowerCase();
    const visibleCols = this.activeVisibleColumns();
    const sortCol = this.sortColumn();
    const sortDir = this.sortDirection();

    let list = res.rows;
    if (q) {
      list = list.filter((row) =>
        visibleCols.some((col) => {
          const val = row[col.key];
          return val !== undefined && val !== null && String(val).toLowerCase().includes(q);
        })
      );
    }

    if (sortCol) {
      list = [...list].sort((a, b) => {
        const va = a[sortCol] ?? '';
        const vb = b[sortCol] ?? '';
        if (typeof va === 'number' && typeof vb === 'number') {
          return sortDir === 'asc' ? va - vb : vb - va;
        }
        const sa = String(va).toLowerCase();
        const sb = String(vb).toLowerCase();
        const cmp = sa.localeCompare(sb, undefined, { numeric: true });
        return sortDir === 'asc' ? cmp : -cmp;
      });
    }

    return list;
  });

  protected readonly totalPages = computed<number>(() => {
    const total = this.filteredAndSortedRows().length;
    const size = this.pageSize();
    return Math.max(1, Math.ceil(total / size));
  });

  protected readonly pagedRows = computed<Record<string, any>[]>(() => {
    const rows = this.filteredAndSortedRows();
    const size = this.pageSize();
    const page = Math.min(this.currentPage(), this.totalPages());
    const start = (page - 1) * size;
    return rows.slice(start, start + size);
  });

  // Modals (Row JSON inspector & Report Source Code inspector)
  protected readonly inspectedRowJson = signal<string | null>(null);
  protected readonly inspectedRowTitle = signal<string>('');
  protected readonly showSourceModal = signal<boolean>(false);
  protected readonly copyFeedback = signal<string>('');

  // Studio / Scaffold Generator state
  protected readonly studioTab = signal<'generator' | 'template' | 'howto'>('howto');
  protected readonly blueprintForm = signal<CustomBlueprintConfig>({
    id: 'roles-governance-audit',
    name: 'Roles & Governance Audit Report',
    description:
      'Extracts all configured Roles across the tenant with owner details, requestability, enabled status, and access profile counts.',
    category: 'Identities & Access',
    icon: 'pi pi-id-card',
    author: 'Administrator Console',
    endpoint: '/roles/v1?limit=250&sorters=name',
    columnsCsv: 'id:Role ID, name:Role Name, description:Description, enabled:Enabled, requestable:Requestable, owner.name:Owner Name, created:Created Date',
  });

  protected readonly generatedReportCode = computed<string>(() => {
    return this.buildReportTypeScriptFile(this.blueprintForm());
  });

  ngOnInit(): void {
    this.loadSavedCustomBlueprints();
    const initial = this.activeReport();
    if (initial) {
      this.selectReport(initial.id);
    }
  }

  protected createExecutionContext(): ReportExecutionContext {
    return {
      plugin: this.plugin,
      reportProgress: (message: string, percent: number, rowsLoaded?: number) => {
        this.progressMessage.set(message);
        this.progressPercent.set(percent);
        if (rowsLoaded !== undefined) {
          this.progressRows.set(rowsLoaded);
        }
      },
    };
  }

  async selectReport(reportId: string): Promise<void> {
    this.closeDropdowns();
    this.activeReportId.set(reportId);
    this.activeView.set('runner');
    this.executionResult.set(null);
    this.runError.set('');
    this.metadataError.set('');
    this.tableSearch.set('');
    this.columnSearch.set('');
    this.columnGroupFilter.set('ALL');
    this.sortColumn.set('');
    this.currentPage.set(1);

    const report = this.allReports().find((r) => r.id === reportId);
    if (!report) return;

    this.loadingMetadata.set(true);
    try {
      const ctx = this.createExecutionContext();
      const meta = await report.loadMetadata(ctx);
      this.activeMetadata.set(meta);
      this.filterValues.set({ ...(meta.defaultFilters || {}) });

      const defaultCols = meta.availableColumns
        .filter((c) => c.defaultSelected)
        .map((c) => c.key);
      this.selectedColumnKeys.set(
        defaultCols.length > 0 ? defaultCols : meta.availableColumns.slice(0, 8).map((c) => c.key)
      );
    } catch (err: any) {
      this.metadataError.set(err?.message || 'Failed to load dynamic report metadata from tenant.');
    } finally {
      this.loadingMetadata.set(false);
    }
  }

  async runActiveReport(): Promise<void> {
    this.closeDropdowns();
    const report = this.activeReport();
    if (!report || this.runningReport()) return;

    this.runningReport.set(true);
    this.runError.set('');
    this.progressMessage.set('Initializing report execution...');
    this.progressPercent.set(2);
    this.progressRows.set(0);
    this.currentPage.set(1);

    try {
      const ctx = this.createExecutionContext();
      const result = await report.run(ctx, {
        filters: this.filterValues(),
        selectedColumns: this.selectedColumnKeys(),
      });
      this.executionResult.set(result);
      this.lastRunTimestamp.set(new Date());
    } catch (err: any) {
      this.runError.set(err?.message || String(err));
    } finally {
      this.runningReport.set(false);
    }
  }

  // Filter helpers
  protected toggleDropdown(key: string, event: MouseEvent): void {
    event.stopPropagation();
    this.openDropdownKey.update((curr) => (curr === key ? null : key));
  }

  protected closeDropdowns(): void {
    this.openDropdownKey.set(null);
  }

  protected getSelectedOptionLabel(field: ReportFilterField): string {
    const currentVal = this.getFilterValue(field.key);
    const match = (field.options || []).find((o) => o.value === currentVal);
    if (match) {
      return match.badge ? `${match.label} (${match.badge})` : match.label;
    }
    return field.placeholder || '-- Select --';
  }

  protected selectFilterOption(field: ReportFilterField, value: string): void {
    this.openDropdownKey.set(null);
    void this.setFilterValue(field, value);
  }

  protected selectPageSizeOption(size: number): void {
    this.openDropdownKey.set(null);
    this.setPageSize(size);
  }

  protected selectStudioCategory(category: ReportCategory): void {
    this.openDropdownKey.set(null);
    this.updateBlueprintField('category', category);
  }

  @HostListener('document:click')
  protected onDocumentClick(): void {
    if (this.openDropdownKey() !== null) {
      this.closeDropdowns();
    }
  }

  @HostListener('document:keydown.escape')
  protected onEscapeKey(): void {
    if (this.openDropdownKey() !== null) {
      this.closeDropdowns();
    }
  }

  protected getFilterValue(key: string): any {
    return this.filterValues()[key];
  }

  protected async setFilterValue(field: ReportFilterField, value: any): Promise<void> {
    this.filterValues.update((curr) => ({ ...curr, [field.key]: value }));

    const report = this.activeReport();
    const meta = this.activeMetadata();
    if (field.triggersColumnDiscovery && report?.onFilterChange && meta) {
      this.loadingColumns.set(true);
      try {
        const ctx = this.createExecutionContext();
        const updated = await report.onFilterChange(ctx, this.filterValues(), meta);
        if (updated && updated.availableColumns) {
          const prevSelected = new Set(this.selectedColumnKeys());
          const newCols = updated.availableColumns;
          // Keep existing selected columns + any newly discovered defaultSelected columns
          for (const col of newCols) {
            if (col.defaultSelected) {
              prevSelected.add(col.key);
            }
          }
          const validKeys = new Set(newCols.map((c) => c.key));
          this.selectedColumnKeys.set(Array.from(prevSelected).filter((k) => validKeys.has(k)));
          this.activeMetadata.set({
            ...meta,
            ...updated,
          });
        }
      } catch {
        // ignore column discovery error
      } finally {
        this.loadingColumns.set(false);
      }
    }
  }

  protected isMultiselectOptionSelected(key: string, optionValue: string): boolean {
    const arr = this.filterValues()[key];
    return Array.isArray(arr) && arr.includes(optionValue);
  }

  protected toggleMultiselectOption(field: ReportFilterField, optionValue: string): void {
    const curr = Array.isArray(this.filterValues()[field.key])
      ? [...this.filterValues()[field.key]]
      : [];
    const idx = curr.indexOf(optionValue);
    if (idx >= 0) {
      curr.splice(idx, 1);
    } else {
      curr.push(optionValue);
    }
    this.setFilterValue(field, curr);
  }

  protected selectAllMultiselectOptions(field: ReportFilterField): void {
    const allVals = (this.getFilteredMultiselectOptions(field) || []).map((o) => o.value);
    const curr = new Set(Array.isArray(this.filterValues()[field.key]) ? this.filterValues()[field.key] : []);
    for (const v of allVals) curr.add(v);
    this.setFilterValue(field, Array.from(curr));
  }

  protected clearMultiselectOptions(field: ReportFilterField): void {
    this.setFilterValue(field, []);
  }

  protected getMultiselectSearch(key: string): string {
    return this.multiselectSearchMap()[key] || '';
  }

  protected setMultiselectSearch(key: string, val: string): void {
    this.multiselectSearchMap.update((m) => ({ ...m, [key]: val }));
  }

  protected getFilteredMultiselectOptions(field: ReportFilterField): ReportFilterOption[] {
    const opts = field.options || [];
    const q = (this.multiselectSearchMap()[field.key] || '').trim().toLowerCase();
    if (!q) return opts;
    return opts.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q) ||
        (o.badge && o.badge.toLowerCase().includes(q))
    );
  }

  protected applyDateRangePreset(daysBack: number | null): void {
    const meta = this.activeMetadata();
    if (!meta) return;
    if (daysBack === null) {
      this.filterValues.update((curr) => ({ ...curr, startDate: '', endDate: '' }));
      return;
    }
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - daysBack);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    this.filterValues.update((curr) => ({
      ...curr,
      startDate: fmt(start),
      endDate: fmt(end),
    }));
  }

  // Column selector helpers
  protected isColumnSelected(colKey: string): boolean {
    return this.selectedColumnKeys().includes(colKey);
  }

  protected toggleColumn(colKey: string): void {
    this.selectedColumnKeys.update((curr) => {
      if (curr.includes(colKey)) {
        return curr.length > 1 ? curr.filter((k) => k !== colKey) : curr;
      }
      return [...curr, colKey];
    });
  }

  protected selectAllVisibleColumns(): void {
    const visibleKeys = this.filteredAvailableColumns().map((c) => c.key);
    const set = new Set(this.selectedColumnKeys());
    for (const k of visibleKeys) set.add(k);
    this.selectedColumnKeys.set(Array.from(set));
  }

  protected resetDefaultColumns(): void {
    const cols = this.activeMetadata()?.availableColumns ?? [];
    const defaults = cols.filter((c) => c.defaultSelected).map((c) => c.key);
    this.selectedColumnKeys.set(defaults.length > 0 ? defaults : cols.slice(0, 6).map((c) => c.key));
  }

  protected clearOptionalColumns(): void {
    const cols = this.activeMetadata()?.availableColumns ?? [];
    const firstFew = cols.slice(0, 3).map((c) => c.key);
    this.selectedColumnKeys.set(firstFew);
  }

  // Table sorting & formatting helpers
  protected toggleSort(colKey: string): void {
    if (this.sortColumn() === colKey) {
      this.sortDirection.update((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      this.sortColumn.set(colKey);
      this.sortDirection.set('asc');
    }
  }

  protected prevPage(): void {
    this.currentPage.update((p) => Math.max(1, p - 1));
  }

  protected nextPage(): void {
    this.currentPage.update((p) => Math.min(this.totalPages(), p + 1));
  }

  protected setPageSize(size: number): void {
    this.pageSize.set(Number(size) || 50);
    this.currentPage.set(1);
  }

  protected formatJson(val: unknown): string {
    if (val === undefined || val === null) return '';
    if (typeof val === 'string') return val;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }

  protected removeCustomReport(reportId: string, event: Event): void {
    event.stopPropagation();
    this.runtimeCustomReports.update((curr) => curr.filter((r) => r.id !== reportId));
    try {
      const existingRaw = localStorage.getItem(CUSTOM_REPORTS_STORAGE_KEY);
      if (existingRaw) {
        const list: CustomBlueprintConfig[] = JSON.parse(existingRaw);
        localStorage.setItem(
          CUSTOM_REPORTS_STORAGE_KEY,
          JSON.stringify(list.filter((b) => b.id !== reportId))
        );
      }
    } catch {
      // ignore
    }
    if (this.activeReportId() === reportId) {
      this.selectReport('multi-source-accounts');
    }
  }

  protected isCustomRuntimeReport(reportId: string): boolean {
    return this.runtimeCustomReports().some((r) => r.id === reportId);
  }

  protected formatCellValue(row: Record<string, any>, col: ReportColumnDefinition): string {
    const val = row[col.key];
    if (val === undefined || val === null || val === '') return '—';
    if (typeof val === 'boolean') return val ? 'True' : 'False';
    if (col.type === 'date' && typeof val === 'string') {
      const d = new Date(val);
      if (!isNaN(d.getTime())) {
        return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
      }
    }
    if (typeof val === 'object') return JSON.stringify(val);
    return String(val);
  }

  protected getBadgeTone(val: unknown): string {
    const s = String(val || '').toUpperCase();
    if (['COMPLETED', 'ACTIVE', 'SUCCESS', 'CSV_EXTRACTED', 'SIGNED_OFF', 'CORRELATED', 'TRUE'].includes(s)) {
      return 'badge-success';
    }
    if (['STAGED', 'PENDING', 'ACTIVATING', 'COMPLETING', 'OPEN', 'UNREGISTERED'].includes(s)) {
      return 'badge-warn';
    }
    if (['ERROR', 'CANCELING', 'REVOKED', 'DISABLED', 'LOCKED', 'INACTIVE', 'TERMINATED'].includes(s)) {
      return 'badge-danger';
    }
    return 'badge-info';
  }

  protected inspectRow(row: Record<string, any>): void {
    const raw = row['_raw'] ?? row;
    this.inspectedRowTitle.set(
      String(row['name'] || row['displayName'] || row['campaignName'] || row['id'] || 'Row Record')
    );
    this.inspectedRowJson.set(JSON.stringify(raw, null, 2));
  }

  // Export CSV / JSON / TSV / Artifacts
  protected exportCsv(): void {
    const rows = this.filteredAndSortedRows();
    const cols = this.activeVisibleColumns();
    const report = this.activeReport();
    if (!report || rows.length === 0) return;

    const escapeCsv = (val: unknown): string => {
      if (val === undefined || val === null) return '';
      const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
      if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const headerLine = cols.map((c) => escapeCsv(c.label)).join(',');
    const dataLines = rows.map((row) => cols.map((c) => escapeCsv(row[c.key])).join(','));
    const csvContent = [headerLine, ...dataLines].join('\r\n');

    const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const filename = `${report.id}-${timestamp}.csv`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    this.triggerBlobDownload(blob, filename);
    this.messageService.add({
      severity: 'success',
      summary: 'CSV Export Ready',
      detail: `Downloaded ${rows.length.toLocaleString()} rows to ${filename}`,
    });
  }

  protected exportJson(): void {
    const rows = this.filteredAndSortedRows();
    const cols = this.activeVisibleColumns();
    const report = this.activeReport();
    if (!report || rows.length === 0) return;

    const projected = rows.map((row) => {
      const obj: Record<string, any> = {};
      for (const c of cols) {
        obj[c.key] = row[c.key] ?? null;
      }
      return obj;
    });

    const payload = {
      reportId: report.id,
      reportName: report.name,
      tenant: this.plugin.getTenantOrg(),
      exportedAt: new Date().toISOString(),
      filtersApplied: this.filterValues(),
      selectedColumns: cols.map((c) => ({ key: c.key, label: c.label })),
      totalRows: projected.length,
      rows: projected,
    };

    const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const filename = `${report.id}-${timestamp}.json`;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    this.triggerBlobDownload(blob, filename);
    this.messageService.add({
      severity: 'success',
      summary: 'JSON Export Ready',
      detail: `Downloaded ${projected.length.toLocaleString()} rows to ${filename}`,
    });
  }

  protected downloadArtifact(artifact: ReportArtifactFile): void {
    const blob = new Blob([artifact.content], { type: artifact.mimeType || 'text/csv' });
    this.triggerBlobDownload(blob, artifact.name);
    this.messageService.add({
      severity: 'success',
      summary: 'Artifact Downloaded',
      detail: artifact.name,
    });
  }

  protected async copyText(text: string, label = 'Copied to clipboard!'): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.triggerCopyFeedback(label);
    } catch {
      this.messageService.add({
        severity: 'warn',
        summary: 'Clipboard Blocked',
        detail: 'Host iframe policy restricts clipboard writes; use Download instead.',
      });
    }
  }

  private triggerBlobDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.style.display = 'none';
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  private triggerCopyFeedback(msg: string): void {
    this.copyFeedback.set(msg);
    setTimeout(() => {
      if (this.copyFeedback() === msg) {
        this.copyFeedback.set('');
      }
    }, 2600);
  }

  // ============================================================================
  // Report Studio / Scaffold Generator & Live Custom Report Registration
  // ============================================================================

  protected updateBlueprintField<K extends keyof CustomBlueprintConfig>(
    key: K,
    value: CustomBlueprintConfig[K]
  ): void {
    this.blueprintForm.update((curr) => ({ ...curr, [key]: value }));
  }

  protected applyPresetBlueprint(preset: 'roles' | 'access-profiles' | 'entitlements' | 'workflows' | 'sod'): void {
    const presets: Record<string, CustomBlueprintConfig> = {
      roles: {
        id: 'roles-governance-audit',
        name: 'Roles & Governance Audit Report',
        description: 'Extracts all Business Roles across the tenant with owner, requestable flag, enabled state, and access profile counts.',
        category: 'Identities & Access',
        icon: 'pi pi-id-card',
        author: 'Administrator Console',
        endpoint: '/roles/v1?limit=250&sorters=name',
        columnsCsv: 'id:Role ID, name:Role Name, description:Description, enabled:Enabled, requestable:Requestable, owner.name:Owner Name, created:Created Date',
      },
      'access-profiles': {
        id: 'access-profiles-inventory',
        name: 'Access Profiles Inventory Report',
        description: 'Extracts all Access Profiles across the tenant with bound source name, owner, requestability, and entitlement counts.',
        category: 'Accounts & Sources',
        icon: 'pi pi-key',
        author: 'Administrator Console',
        endpoint: '/access-profiles/v1?limit=250&sorters=name',
        columnsCsv: 'id:Access Profile ID, name:Access Profile Name, source.name:Source Name, owner.name:Owner Name, enabled:Enabled, requestable:Requestable, created:Created Date',
      },
      entitlements: {
        id: 'privileged-entitlements-catalog',
        name: 'Entitlements Catalog Report',
        description: 'Extracts source entitlements with attribute type, value, source name, privileged flag, and requestability.',
        category: 'Accounts & Sources',
        icon: 'pi pi-shield',
        author: 'Administrator Console',
        endpoint: '/entitlements/v1?limit=250&sorters=name',
        columnsCsv: 'id:Entitlement ID, name:Entitlement Name, attribute:Attribute, value:Value, source.name:Source Name, privileged:Privileged, requestable:Requestable',
      },
      workflows: {
        id: 'workflows-automation-inventory',
        name: 'Workflows Automation Inventory',
        description: 'Lists all SailPoint Workflows with execution state, trigger type, owner, and modification timestamps.',
        category: 'Security & Compliance',
        icon: 'pi pi-sitemap',
        author: 'Administrator Console',
        endpoint: '/workflows/v1',
        columnsCsv: 'id:Workflow ID, name:Workflow Name, description:Description, enabled:Enabled, trigger.type:Trigger Type, owner.name:Owner Name, created:Created Date',
      },
      sod: {
        id: 'sod-policies-compliance',
        name: 'SOD Policies Compliance Report',
        description: 'Exports Separation of Duties (SOD) policies, policy state, violation owner, and conflicting access configuration.',
        category: 'Governance & Certifications',
        icon: 'pi pi-exclamation-triangle',
        author: 'Administrator Console',
        endpoint: '/sod-policies/v1?limit=250',
        columnsCsv: 'id:Policy ID, name:Policy Name, description:Description, state:Policy State, type:Policy Type, created:Created Date, modified:Modified Date',
      },
    };
    if (presets[preset]) {
      this.blueprintForm.set(presets[preset]);
    }
  }

  protected downloadGeneratedReportFile(): void {
    const bp = this.blueprintForm();
    const safeId = bp.id.replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'custom-report';
    const code = this.generatedReportCode();
    const filename = `${safeId}.report.ts`;
    const blob = new Blob([code], { type: 'text/typescript;charset=utf-8;' });
    this.triggerBlobDownload(blob, filename);
    this.messageService.add({
      severity: 'success',
      summary: 'Template Downloaded',
      detail: filename,
    });
  }

  protected registerBlueprintLive(): void {
    const bp = this.blueprintForm();
    const mod = this.compileBlueprintToRuntimeModule(bp);
    this.runtimeCustomReports.update((curr) => {
      const filtered = curr.filter((r) => r.id !== mod.id);
      return [...filtered, mod];
    });
    this.saveCustomBlueprints(bp);
    this.selectReport(mod.id);
  }

  private compileBlueprintToRuntimeModule(bp: CustomBlueprintConfig): ReportPluginModule {
    const safeId = bp.id.replace(/[^a-z0-9-]/gi, '-').toLowerCase() || `custom-${Date.now()}`;
    const parsedCols: ReportColumnDefinition[] = bp.columnsCsv
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((pair) => {
        const [rawKey, rawLabel] = pair.split(':').map((s) => s.trim());
        const key = rawKey || 'name';
        const label = rawLabel || key;
        return {
          key,
          label,
          group: 'Report Columns',
          defaultSelected: true,
        };
      });

    const codePreview = this.buildReportTypeScriptFile(bp);

    return {
      id: safeId,
      name: bp.name || safeId,
      description: bp.description,
      category: bp.category,
      icon: bp.icon || 'pi pi-file-export',
      version: '1.0.0',
      author: bp.author || 'Custom Developer',
      tags: ['Custom', 'Modular', 'Auto-Discovered'],
      endpointsUsed: [`GET ${bp.endpoint}`],
      fileName: `${safeId}.report.ts`,
      sourceCodePreview: codePreview,

      async loadMetadata(): Promise<ReportDynamicMetadata> {
        return {
          filters: [
            {
              key: 'keyword',
              label: 'Keyword Search Filter',
              type: 'text',
              placeholder: 'Filter rows by name or description...',
              defaultValue: '',
            },
          ],
          availableColumns: parsedCols,
          defaultFilters: { keyword: '' },
        };
      },

      async run(ctx: ReportExecutionContext, params): Promise<ReportExecutionResult> {
        ctx.reportProgress(`Querying ${bp.endpoint}...`, 25, 0);
        const raw = await ctx.plugin.get<any>(bp.endpoint);
        const items: any[] = Array.isArray(raw)
          ? raw
          : Array.isArray(raw?.items)
          ? raw.items
          : [];

        const kw = String(params.filters['keyword'] || '').trim().toLowerCase();
        const readDotPath = (obj: any, path: string): any => {
          return path.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : ''), obj);
        };

        const rows = items
          .filter((item) => {
            if (!kw) return true;
            return JSON.stringify(item).toLowerCase().includes(kw);
          })
          .map((item) => {
            const row: Record<string, any> = { _raw: item };
            for (const col of parsedCols) {
              const val = readDotPath(item, col.key);
              row[col.key] = Array.isArray(val) ? val.length : val ?? '';
            }
            return row;
          });

        ctx.reportProgress('Report execution complete.', 100, rows.length);
        return {
          rows,
          totalCount: rows.length,
          summaryMetrics: [
            { label: 'Total Records', value: rows.length, icon: bp.icon, tone: 'primary' },
            { label: 'Selected Columns', value: params.selectedColumns.length, icon: 'pi pi-table', tone: 'info' },
          ],
        };
      },
    };
  }

  private saveCustomBlueprints(newBp: CustomBlueprintConfig): void {
    try {
      const existingRaw = localStorage.getItem(CUSTOM_REPORTS_STORAGE_KEY);
      const list: CustomBlueprintConfig[] = existingRaw ? JSON.parse(existingRaw) : [];
      const next = [...list.filter((b) => b.id !== newBp.id), newBp];
      localStorage.setItem(CUSTOM_REPORTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  }

  private loadSavedCustomBlueprints(): void {
    try {
      const existingRaw = localStorage.getItem(CUSTOM_REPORTS_STORAGE_KEY);
      if (!existingRaw) return;
      const list: CustomBlueprintConfig[] = JSON.parse(existingRaw);
      if (Array.isArray(list)) {
        this.runtimeCustomReports.set(list.map((bp) => this.compileBlueprintToRuntimeModule(bp)));
      }
    } catch {
      // ignore
    }
  }

  private buildReportTypeScriptFile(bp: CustomBlueprintConfig): string {
    const safeId = bp.id.replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'custom-report';
    const pascalName =
      safeId
        .split('-')
        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
        .join('') + 'Report';

    const parsedCols = bp.columnsCsv
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((pair) => {
        const [rawKey, rawLabel] = pair.split(':').map((s) => s.trim());
        return { key: rawKey || 'name', label: rawLabel || rawKey || 'Name' };
      });

    const colsCode = parsedCols
      .map(
        (c) =>
          `      { key: ${JSON.stringify(c.key)}, label: ${JSON.stringify(c.label)}, group: 'Core Fields', defaultSelected: true },`
      )
      .join('\n');

    return `/**
 * Drop this file into: src/app/reports/${safeId}.report.ts
 * Auto-discovered by scripts/discover-reports.mjs during npm start / npm run build!
 */
import {
  ReportColumnDefinition,
  ReportDynamicMetadata,
  ReportExecutionContext,
  ReportExecutionResult,
  ReportPluginModule,
  ReportRunParams,
} from '@core';

function getByPath(obj: any, path: string): any {
  return path.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : ''), obj);
}

export const ${pascalName}: ReportPluginModule = {
  id: ${JSON.stringify(safeId)},
  name: ${JSON.stringify(bp.name)},
  description: ${JSON.stringify(bp.description)},
  category: ${JSON.stringify(bp.category)},
  icon: ${JSON.stringify(bp.icon)},
  version: '1.0.0',
  author: ${JSON.stringify(bp.author)},
  tags: ['Custom', 'Modular', 'Universal'],
  endpointsUsed: [${JSON.stringify(`GET ${bp.endpoint}`)}],

  async loadMetadata(): Promise<ReportDynamicMetadata> {
    const availableColumns: ReportColumnDefinition[] = [
${colsCode}
    ];

    return {
      filters: [
        {
          key: 'keyword',
          label: 'Keyword Filter',
          type: 'text',
          placeholder: 'Filter records by keyword...',
          defaultValue: '',
        },
      ],
      availableColumns,
      defaultFilters: { keyword: '' },
    };
  },

  async run(ctx: ReportExecutionContext, params: ReportRunParams): Promise<ReportExecutionResult> {
    ctx.reportProgress('Fetching data from SailPoint ISC...', 25, 0);
    const response = await ctx.plugin.get<any>(${JSON.stringify(bp.endpoint)});
    const items: any[] = Array.isArray(response) ? response : (response?.items ?? []);

    const kw = String(params.filters['keyword'] || '').trim().toLowerCase();
    const filtered = items.filter((item) => !kw || JSON.stringify(item).toLowerCase().includes(kw));

    const columnKeys = ${JSON.stringify(parsedCols.map((c) => c.key))};
    const rows = filtered.map((item) => {
      const row: Record<string, any> = { _raw: item };
      for (const key of columnKeys) {
        row[key] = getByPath(item, key);
      }
      return row;
    });

    ctx.reportProgress('Report complete.', 100, rows.length);
    return {
      rows,
      totalCount: rows.length,
      summaryMetrics: [
        { label: 'Total Records', value: rows.length, icon: ${JSON.stringify(bp.icon)}, tone: 'primary' },
      ],
    };
  },
};

export default ${pascalName};
`;
  }
}
