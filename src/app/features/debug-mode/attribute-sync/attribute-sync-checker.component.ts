import { CommonModule } from '@angular/common';
import {
  Component,
  computed,
  effect,
  ElementRef,
  EventEmitter,
  HostListener,
  inject,
  OnInit,
  Output,
  signal,
  ViewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { TagModule } from 'primeng/tag';
import { TooltipModule } from 'primeng/tooltip';
import { SailpointPluginService } from '@core';
import {
  AttributeBreakdownStat,
  AttributeSyncRow,
  BulkSyncItemResult,
  BulkSyncTarget,
  SourceOption,
} from './attribute-sync.models';
import { AttributeSyncReportService } from './attribute-sync-report.service';

export type StatusQuickFilter =
  | 'all'
  | 'will-sync'
  | 'out-of-sync-enabled'
  | 'out-of-sync-all'
  | 'out-of-sync-disabled'
  | 'in-sync'
  | 'uncorrelated';

export type SortField =
  | 'identityName'
  | 'identityState'
  | 'lifecycleState'
  | 'accountName'
  | 'idAttrName'
  | 'identityValue'
  | 'accountValue'
  | 'status';

@Component({
  selector: 'app-attribute-sync-checker',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    TooltipModule,
    DialogModule,
    ButtonModule,
    TagModule,
  ],
  templateUrl: './attribute-sync-checker.component.html',
  styleUrl: './attribute-sync-checker.component.scss',
})
export class AttributeSyncCheckerComponent implements OnInit {
  protected readonly reportService = inject(AttributeSyncReportService);
  private readonly plugin = inject(SailpointPluginService);
  private readonly messageService = inject(MessageService);
  protected readonly Math = Math;

  @Output() backToExplorer = new EventEmitter<void>();

  @ViewChild('sourceDropdown') sourceDropdownEl?: ElementRef<HTMLElement>;
  @ViewChild('sourceSearchInput') sourceSearchInputEl?: ElementRef<HTMLInputElement>;
  @ViewChild('scopeDropdown') scopeDropdownEl?: ElementRef<HTMLElement>;

  // Source Picker & Run Controls
  readonly sourceDropdownOpen = signal<boolean>(false);
  readonly sourceSearch = signal<string>('');
  readonly scopeDropdownOpen = signal<boolean>(false);
  readonly scopeOptions: ReadonlyArray<{ label: string; value: number | null }> = [
    { label: 'All Accounts', value: null },
    { label: 'First 500 Accounts', value: 500 },
    { label: 'First 1,000 Accounts', value: 1000 },
    { label: 'First 2,500 Accounts', value: 2500 },
    { label: 'First 5,000 Accounts', value: 5000 },
    { label: 'First 10,000 Accounts', value: 10000 },
  ];
  readonly accountCap = signal<number | null>(null); // null = All
  readonly concurrency = signal<number>(8);
  readonly showBreakdown = signal<boolean>(true);

  // Filters & Sorting
  readonly statusFilter = signal<StatusQuickFilter>('all');
  readonly attributeFilter = signal<string>('ALL');
  readonly syncConfigFilter = signal<'ALL' | 'ENABLED' | 'DISABLED'>('ALL');
  readonly identityStateFilter = signal<string>('ALL');
  readonly lifecycleStateFilter = signal<string>('ALL');
  readonly accountStatusFilter = signal<'ALL' | 'ENABLED' | 'DISABLED' | 'LOCKED'>('ALL');
  readonly searchQuery = signal<string>('');

  readonly sortField = signal<SortField>('status');
  readonly sortDir = signal<'asc' | 'desc'>('asc');

  // Pagination
  readonly pageSize = signal<number>(50);
  readonly currentPage = signal<number>(1);

  // Modals & Action State
  readonly inspectedRow = signal<AttributeSyncRow | null>(null);
  readonly identitySyncTarget = signal<AttributeSyncRow | null>(null);
  readonly sourceSyncConfirmVisible = signal<boolean>(false);
  readonly triggeringIdentitySync = signal<boolean>(false);
  readonly triggeringSourceSync = signal<boolean>(false);

  // Full-Source Streaming CSV Export Modal
  readonly fullExportDialogVisible = signal<boolean>(false);
  readonly fullExportConcurrency = signal<number>(8);

  // Bulk Sync Filtered Identities Modal
  readonly bulkSyncDialogVisible = signal<boolean>(false);
  readonly bulkSyncConcurrency = signal<number>(5);
  readonly bulkSyncResultsFilter = signal<'all' | 'failed'>('all');

  readonly selectedSource = computed<SourceOption | null>(() => {
    const id = this.reportService.selectedSourceId();
    if (!id) return null;
    return this.reportService.sources().find((s) => s.id === id) ?? null;
  });

  readonly selectedScopeLabel = computed<string>(() => {
    const cap = this.accountCap();
    return this.scopeOptions.find((o) => o.value === cap)?.label ?? 'All Accounts';
  });

  readonly filteredSources = computed(() => {
    const q = this.sourceSearch().trim().toLowerCase();
    const all = this.reportService.sources();
    if (!q) return all;
    return all.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.type.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
    );
  });

  readonly progressPercent = computed<number>(() => {
    const p = this.reportService.progress();
    if (!p.running && p.phase === 'complete') return 100;
    if (p.totalTasks <= 0) return 0;
    return Math.min(99, Math.round((p.completedTasks / p.totalTasks) * 100));
  });

  readonly enabledMappingsCount = computed(() => {
    const prev = this.reportService.preview();
    return prev ? prev.mappings.filter((m) => m.enabled).length : 0;
  });

  readonly identityStateOptions = computed<string[]>(() => {
    const set = new Set<string>();
    for (const r of this.reportService.rows()) {
      if (r.identityState) set.add(r.identityState);
    }
    return Array.from(set).sort();
  });

  readonly lifecycleStateOptions = computed<string[]>(() => {
    const set = new Set<string>();
    for (const r of this.reportService.rows()) {
      if (r.lifecycleState) set.add(r.lifecycleState);
    }
    return Array.from(set).sort();
  });

  readonly attributeOptions = computed<string[]>(() => {
    return Array.from(new Set(this.reportService.activeMappings().map((m) => m.name)));
  });

  readonly filteredRows = computed<AttributeSyncRow[]>(() => {
    const rows = this.reportService.rows();
    const status = this.statusFilter();
    const attr = this.attributeFilter();
    const syncCfg = this.syncConfigFilter();
    const idState = this.identityStateFilter();
    const lcs = this.lifecycleStateFilter();
    const acctStatus = this.accountStatusFilter();
    const q = this.searchQuery().trim().toLowerCase();

    const filtered = rows.filter((r) => {
      if (status === 'will-sync' && !r.willSync) return false;
      if (status === 'out-of-sync-enabled' && (r.inSync || !r.syncEnabled)) return false;
      if (status === 'out-of-sync-all' && r.inSync) return false;
      if (status === 'out-of-sync-disabled' && (r.inSync || r.syncEnabled)) return false;
      if (status === 'in-sync' && !r.inSync) return false;
      if (status === 'uncorrelated' && !r.isUncorrelated) return false;

      if (attr !== 'ALL' && r.idAttrName !== attr) return false;
      if (syncCfg === 'ENABLED' && !r.syncEnabled) return false;
      if (syncCfg === 'DISABLED' && r.syncEnabled) return false;
      if (idState !== 'ALL' && r.identityState !== idState) return false;
      if (lcs !== 'ALL' && r.lifecycleState !== lcs) return false;

      if (acctStatus === 'ENABLED' && r.accountDisabled) return false;
      if (acctStatus === 'DISABLED' && !r.accountDisabled) return false;
      if (acctStatus === 'LOCKED' && !r.accountLocked) return false;

      if (q) {
        const hit =
          r.identityName.toLowerCase().includes(q) ||
          r.accountName.toLowerCase().includes(q) ||
          r.accountNativeId.toLowerCase().includes(q) ||
          r.idAttrName.toLowerCase().includes(q) ||
          r.acctAttrName.toLowerCase().includes(q) ||
          r.identityValue.toLowerCase().includes(q) ||
          r.accountValue.toLowerCase().includes(q);
        if (!hit) return false;
      }

      return true;
    });

    const field = this.sortField();
    const dir = this.sortDir() === 'asc' ? 1 : -1;

    return [...filtered].sort((a, b) => {
      if (field === 'status') {
        const rank = (r: AttributeSyncRow): number => {
          if (r.willSync) return 0;
          if (!r.inSync && r.syncEnabled) return 1;
          if (!r.inSync && !r.syncEnabled) return 2;
          return 3;
        };
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff * dir;
        return a.identityName.localeCompare(b.identityName) * dir;
      }

      const va = String(a[field] ?? '');
      const vb = String(b[field] ?? '');
      return va.localeCompare(vb) * dir;
    });
  });

  readonly totalPages = computed<number>(() => {
    const total = this.filteredRows().length;
    const size = this.pageSize();
    return Math.max(1, Math.ceil(total / size));
  });

  readonly pagedRows = computed<AttributeSyncRow[]>(() => {
    const page = Math.min(this.currentPage(), this.totalPages());
    const size = this.pageSize();
    const start = (page - 1) * size;
    return this.filteredRows().slice(start, start + size);
  });

  readonly hasActiveFilters = computed<boolean>(() => {
    return (
      this.statusFilter() !== 'all' ||
      this.attributeFilter() !== 'ALL' ||
      this.syncConfigFilter() !== 'ALL' ||
      this.identityStateFilter() !== 'ALL' ||
      this.lifecycleStateFilter() !== 'ALL' ||
      this.accountStatusFilter() !== 'ALL' ||
      this.searchQuery().trim().length > 0
    );
  });

  readonly identityTargetMismatches = computed<AttributeSyncRow[]>(() => {
    const target = this.identitySyncTarget();
    if (!target || !target.identityId) return [];
    return this.reportService
      .rows()
      .filter((r) => r.identityId === target.identityId && !r.inSync && r.syncEnabled);
  });

  readonly filteredUniqueIdentities = computed<BulkSyncTarget[]>(() => {
    const map = new Map<string, BulkSyncTarget>();
    for (const r of this.filteredRows()) {
      if (!r.identityId) continue;
      const existing = map.get(r.identityId);
      if (existing) {
        existing.filteredRowCount++;
        if (!r.inSync && r.syncEnabled) {
          existing.mismatchEnabledCount++;
        }
      } else {
        map.set(r.identityId, {
          identityId: r.identityId,
          identityName: r.identityName,
          identityState: r.identityState,
          lifecycleState: r.lifecycleState,
          accountName: r.accountName,
          accountDisabled: r.accountDisabled,
          filteredRowCount: 1,
          mismatchEnabledCount: !r.inSync && r.syncEnabled ? 1 : 0,
        });
      }
    }
    return Array.from(map.values());
  });

  readonly filteredUncorrelatedRowCount = computed<number>(() => {
    let count = 0;
    for (const r of this.filteredRows()) {
      if (!r.identityId) count++;
    }
    return count;
  });

  readonly fullExportPercent = computed<number>(() => {
    const p = this.reportService.fullExportProgress();
    if (p.phase === 'complete') return 100;
    if (!p.running) return 0;
    if (p.phase === 'fetching-identities') {
      if (p.identitiesTarget <= 0) return 10;
      return Math.min(30, Math.round((p.identitiesFetched / p.identitiesTarget) * 30));
    }
    if (p.accountsTarget <= 0) return 35;
    return Math.min(99, 30 + Math.round((p.accountsFetched / p.accountsTarget) * 70));
  });

  readonly bulkSyncPercent = computed<number>(() => {
    const p = this.reportService.bulkSyncProgress();
    if (p.total <= 0) return 0;
    return Math.round((p.completed / p.total) * 100);
  });

  readonly visibleBulkSyncResults = computed<BulkSyncItemResult[]>(() => {
    const results = this.reportService.bulkSyncProgress().results;
    if (this.bulkSyncResultsFilter() === 'failed') {
      return results.filter((r) => r.status === 'failed');
    }
    return results;
  });

  readonly failedBulkTargets = computed<BulkSyncTarget[]>(() => {
    return this.reportService
      .bulkSyncProgress()
      .results.filter((r) => r.status === 'failed')
      .map((r) => r.target);
  });

  readonly activeFilterSummary = computed<string>(() => {
    const parts: string[] = [`Status: ${this.statusFilter()}`];
    if (this.attributeFilter() !== 'ALL') parts.push(`Attr: ${this.attributeFilter()}`);
    if (this.syncConfigFilter() !== 'ALL') parts.push(`Config: ${this.syncConfigFilter()}`);
    if (this.identityStateFilter() !== 'ALL') parts.push(`ID State: ${this.identityStateFilter()}`);
    if (this.lifecycleStateFilter() !== 'ALL') parts.push(`LCS: ${this.lifecycleStateFilter()}`);
    if (this.accountStatusFilter() !== 'ALL') parts.push(`Acct: ${this.accountStatusFilter()}`);
    if (this.searchQuery().trim()) parts.push(`Search: "${this.searchQuery().trim()}"`);
    return parts.join(' | ');
  });

  constructor() {
    // Auto-select safe default cap when a source preview arrives
    effect(() => {
      const prev = this.reportService.preview();
      if (!prev) return;
      this.accountCap.set(prev.totalAccounts > 5000 ? 2500 : null);
    });

    // Reset to page 1 when filters change
    effect(() => {
      this.statusFilter();
      this.attributeFilter();
      this.syncConfigFilter();
      this.identityStateFilter();
      this.lifecycleStateFilter();
      this.accountStatusFilter();
      this.searchQuery();
      this.pageSize();
      this.currentPage.set(1);
    });
  }

  ngOnInit(): void {
    this.reportService.loadSources();
  }

  onSourceChange(sourceId: string): void {
    this.reportService.previewSource(sourceId);
  }

  toggleSourceDropdown(): void {
    if (this.reportService.loadingSources() || this.reportService.progress().running) {
      return;
    }
    const next = !this.sourceDropdownOpen();
    if (next) {
      this.scopeDropdownOpen.set(false);
    }
    this.sourceDropdownOpen.set(next);
    if (next) {
      setTimeout(() => {
        this.sourceSearchInputEl?.nativeElement.focus();
      }, 0);
    }
  }

  closeSourceDropdown(): void {
    this.sourceDropdownOpen.set(false);
  }

  selectSource(src: SourceOption): void {
    this.sourceDropdownOpen.set(false);
    this.sourceSearch.set('');
    this.onSourceChange(src.id);
  }

  toggleScopeDropdown(): void {
    if (this.reportService.progress().running) {
      return;
    }
    const next = !this.scopeDropdownOpen();
    if (next) {
      this.sourceDropdownOpen.set(false);
    }
    this.scopeDropdownOpen.set(next);
  }

  closeScopeDropdown(): void {
    this.scopeDropdownOpen.set(false);
  }

  selectAccountCap(value: number | null): void {
    this.accountCap.set(value);
    this.scopeDropdownOpen.set(false);
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as Node;
    if (this.sourceDropdownOpen()) {
      const host = this.sourceDropdownEl?.nativeElement;
      if (host && !host.contains(target)) {
        this.closeSourceDropdown();
      }
    }
    if (this.scopeDropdownOpen()) {
      const scopeHost = this.scopeDropdownEl?.nativeElement;
      if (scopeHost && !scopeHost.contains(target)) {
        this.closeScopeDropdown();
      }
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.sourceDropdownOpen()) {
      this.closeSourceDropdown();
    }
    if (this.scopeDropdownOpen()) {
      this.closeScopeDropdown();
    }
  }

  refreshSources(): void {
    this.reportService.loadSources(true);
  }

  runCheck(): void {
    this.closeSourceDropdown();
    this.closeScopeDropdown();
    this.currentPage.set(1);
    this.reportService.runReport(this.accountCap(), this.concurrency());
  }

  cancelCheck(): void {
    this.reportService.cancelReport();
  }

  toggleAttributeCard(stat: AttributeBreakdownStat): void {
    if (this.attributeFilter() === stat.idAttrName) {
      this.attributeFilter.set('ALL');
    } else {
      this.attributeFilter.set(stat.idAttrName);
    }
  }

  setStatusFilter(status: StatusQuickFilter): void {
    this.statusFilter.set(status);
  }

  clearAllFilters(): void {
    this.statusFilter.set('all');
    this.attributeFilter.set('ALL');
    this.syncConfigFilter.set('ALL');
    this.identityStateFilter.set('ALL');
    this.lifecycleStateFilter.set('ALL');
    this.accountStatusFilter.set('ALL');
    this.searchQuery.set('');
  }

  toggleSort(field: SortField): void {
    if (this.sortField() === field) {
      this.sortDir.set(this.sortDir() === 'asc' ? 'desc' : 'asc');
    } else {
      this.sortField.set(field);
      this.sortDir.set('asc');
    }
  }

  goToPage(page: number): void {
    const clamped = Math.max(1, Math.min(this.totalPages(), page));
    this.currentPage.set(clamped);
  }

  inspectRow(row: AttributeSyncRow): void {
    this.inspectedRow.set(row);
  }

  openIdentitySyncConfirm(row: AttributeSyncRow): void {
    if (!row.identityId) return;
    this.identitySyncTarget.set(row);
  }

  async confirmIdentitySync(): Promise<void> {
    const target = this.identitySyncTarget();
    if (!target || !target.identityId) return;

    this.triggeringIdentitySync.set(true);
    try {
      const res = await this.reportService.syncIdentityAttributes(target.identityId);
      this.messageService.add({
        severity: res.success ? 'success' : 'error',
        summary: res.success ? 'Identity Sync Triggered' : 'Identity Sync Failed',
        detail: res.success
          ? `Triggered attribute synchronization for "${target.identityName}".`
          : res.message,
        life: 5000,
      });
      if (res.success) {
        this.identitySyncTarget.set(null);
      }
    } finally {
      this.triggeringIdentitySync.set(false);
    }
  }

  async confirmSourceSync(): Promise<void> {
    const source = this.reportService.reportSource() || this.reportService.preview()?.source;
    if (!source) return;

    this.triggeringSourceSync.set(true);
    try {
      const res = await this.reportService.syncSourceAttributes(source.id);
      this.messageService.add({
        severity: res.success ? 'success' : 'error',
        summary: res.success ? 'Source Sync Triggered' : 'Source Sync Failed',
        detail: res.success
          ? `Triggered source-wide attribute synchronization for "${source.name}".`
          : res.message,
        life: 6000,
      });
      if (res.success) {
        this.sourceSyncConfirmVisible.set(false);
      }
    } finally {
      this.triggeringSourceSync.set(false);
    }
  }

  exportCsv(filteredOnly: boolean): void {
    const source = this.reportService.reportSource();
    const rows = filteredOnly ? this.filteredRows() : this.reportService.rows();
    if (!source || rows.length === 0) return;

    const headers = [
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

    const safeName = source.name.replace(/[^a-zA-Z0-9]/g, '_');
    const stamp = this.reportService.formatFileTimestamp(new Date());
    const suffix = filteredOnly ? '_Filtered' : '';
    const lines: string[] = [headers.map((h) => this.reportService.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.identityName,
          r.identityState,
          r.lifecycleState,
          r.accountName,
          r.accountNativeId,
          r.accountDisabled ? 'TRUE' : 'FALSE',
          r.accountLocked ? 'TRUE' : 'FALSE',
          r.idAttrName,
          r.acctAttrName,
          r.syncEnabled ? 'TRUE' : 'FALSE',
          r.identityValue,
          r.accountValue,
          r.inSync ? 'TRUE' : 'FALSE',
          r.willSync ? 'TRUE' : 'FALSE',
          r.syncEligible ? 'TRUE' : 'FALSE',
        ]
          .map((v) => this.reportService.csvCell(v))
          .join(',')
      );
    }

    const filename = `AttributeSyncReport_${safeName}${suffix}_${stamp}.csv`;
    this.reportService.triggerBlobDownload(
      new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }),
      filename
    );
    this.messageService.add({
      severity: 'success',
      summary: 'CSV Exported',
      detail: `Downloaded ${rows.length.toLocaleString()} row(s) to ${filename}.`,
      life: 4000,
    });
  }

  openFullExportDialog(): void {
    this.fullExportConcurrency.set(this.concurrency());
    if (!this.reportService.fullExportProgress().running) {
      this.reportService.resetFullExport();
    }
    this.fullExportDialogVisible.set(true);
  }

  startFullExport(): void {
    this.reportService.exportFullSourceCsv(this.fullExportConcurrency());
  }

  cancelFullExport(): void {
    this.reportService.cancelFullExport();
  }

  downloadFullExportAgain(): void {
    const file = this.reportService.lastFullExportFile();
    if (!file) return;
    this.reportService.downloadLastFullExport();
    this.messageService.add({
      severity: 'success',
      summary: 'Full CSV Downloaded',
      detail: `Triggered download for ${file.filename}.`,
      life: 4000,
    });
  }

  closeFullExportDialog(): void {
    if (!this.reportService.fullExportProgress().running) {
      this.reportService.resetFullExport();
    }
    this.fullExportDialogVisible.set(false);
  }

  openBulkSyncDialog(): void {
    if (!this.reportService.bulkSyncProgress().running) {
      this.reportService.resetBulkSync();
      this.bulkSyncResultsFilter.set('all');
    }
    this.bulkSyncDialogVisible.set(true);
  }

  startBulkSync(): void {
    const targets = this.filteredUniqueIdentities();
    if (targets.length === 0) return;
    this.bulkSyncResultsFilter.set('all');
    this.reportService.runBulkIdentitySync(targets, this.bulkSyncConcurrency());
  }

  retryFailedBulkSync(): void {
    const failed = this.failedBulkTargets();
    if (failed.length === 0) return;
    this.bulkSyncResultsFilter.set('all');
    this.reportService.runBulkIdentitySync(failed, this.bulkSyncConcurrency());
  }

  cancelBulkSync(): void {
    this.reportService.cancelBulkSync();
  }

  closeBulkSyncDialog(): void {
    if (!this.reportService.bulkSyncProgress().running) {
      this.reportService.resetBulkSync();
    }
    this.bulkSyncDialogVisible.set(false);
  }

  rerunCheckAfterBulkSync(): void {
    this.closeBulkSyncDialog();
    this.runCheck();
  }

  exportJson(): void {
    const source = this.reportService.reportSource();
    const rows = this.filteredRows();
    if (!source || rows.length === 0) return;

    const payload = {
      tenant: this.plugin.getTenantOrg(),
      source,
      generatedAt: this.reportService.progress().generatedAt,
      comparisonOptions: {
        caseInsensitive: this.reportService.caseInsensitive(),
        trimWhitespace: this.reportService.trimWhitespace(),
      },
      summary: this.reportService.summary(),
      attributeBreakdown: this.reportService.attributeBreakdown(),
      rows,
    };

    const safeName = source.name.replace(/[^a-zA-Z0-9]/g, '_');
    const stamp = this.reportService.formatFileTimestamp(new Date());
    const filename = `AttributeSyncReport_${safeName}_${stamp}.json`;
    this.reportService.triggerBlobDownload(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
      filename
    );
    this.messageService.add({
      severity: 'success',
      summary: 'JSON Exported',
      detail: `Downloaded ${rows.length.toLocaleString()} row(s) to ${filename}.`,
      life: 4000,
    });
  }
}
