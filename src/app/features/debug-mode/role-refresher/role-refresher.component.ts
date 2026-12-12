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
import { TooltipModule } from 'primeng/tooltip';
import { RawCriteriaNode } from './role-membership.types';
import { EvaluatedIdentity, RoleOption } from './role-refresher.models';
import { RoleRefresherService } from './role-refresher.service';

export type RoleImpactFilter = 'ALL_IMPACTED' | 'GAIN' | 'LOSE' | 'RETAINED' | 'ALL';

export type RoleSortField =
  | 'name'
  | 'email'
  | 'department'
  | 'lifecycleState'
  | 'changeType';

export interface ConfirmDispatchContext {
  mode: 'SELECTED' | 'ALL_IMPACTED' | 'SINGLE';
  title: string;
  identityIds: string[];
  gainCount: number;
  loseCount: number;
  retainedCount: number;
  singleName?: string;
}

@Component({
  selector: 'app-role-refresher',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, DialogModule, TooltipModule],
  templateUrl: './role-refresher.component.html',
  styleUrl: './role-refresher.component.scss',
})
export class RoleRefresherComponent implements OnInit {
  protected readonly refresherService = inject(RoleRefresherService);
  private readonly messageService = inject(MessageService);
  protected readonly Math = Math;

  @Output() backToExplorer = new EventEmitter<void>();

  @ViewChild('roleDropdown') roleDropdownEl?: ElementRef<HTMLElement>;
  @ViewChild('roleSearchInput') roleSearchInputEl?: ElementRef<HTMLInputElement>;

  // Role Picker & Evaluation Controls
  readonly roleDropdownOpen = signal<boolean>(false);
  readonly roleSearch = signal<string>('');
  readonly concurrency = signal<number>(6);
  readonly warningsExpanded = signal<boolean>(false);

  // Filters, Sorting & Pagination
  readonly activeFilter = signal<RoleImpactFilter>('ALL_IMPACTED');
  readonly searchQuery = signal<string>('');
  readonly sortField = signal<RoleSortField>('changeType');
  readonly sortDir = signal<'asc' | 'desc'>('asc');
  readonly pageSize = signal<number>(50);
  readonly currentPage = signal<number>(1);

  // Confirmation Dialog State
  readonly confirmDispatch = signal<ConfirmDispatchContext | null>(null);

  readonly selectedRole = computed<RoleOption | null>(() => {
    const id = this.refresherService.selectedRoleId();
    if (!id) return null;
    return this.refresherService.roles().find((r) => r.id === id) ?? this.refresherService.evaluatedRole();
  });

  readonly filteredRoles = computed<RoleOption[]>(() => {
    const q = this.roleSearch().trim().toLowerCase();
    const all = this.refresherService.roles();
    if (!q) return all;
    return all.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        (r.description || '').toLowerCase().includes(q) ||
        (r.owner?.name || '').toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q)
    );
  });

  readonly criteriaSummary = computed<string>(() => {
    const role = this.refresherService.evaluatedRole() ?? this.selectedRole();
    if (!role) return '';
    if (role.membershipType === 'IDENTITY_LIST') {
      return 'Static membership assigned by explicit identity list.';
    }
    return formatCriteriaSummary(role.criteria, this.refresherService.sourcesMap());
  });

  readonly progressPercent = computed<number>(() => {
    const p = this.refresherService.progress();
    if (!p.running && p.phase === 'complete') return 100;
    if (p.totalTasks <= 0) return p.running ? 15 : 0;
    return Math.min(99, Math.round((p.completedTasks / p.totalTasks) * 100));
  });

  readonly filteredIdentities = computed<EvaluatedIdentity[]>(() => {
    const list = this.refresherService.evaluatedIdentities();
    const filter = this.activeFilter();
    const q = this.searchQuery().trim().toLowerCase();

    const filtered = list.filter((item) => {
      if (filter === 'ALL_IMPACTED' && item.changeType !== 'GAIN' && item.changeType !== 'LOSE') {
        return false;
      }
      if (filter === 'GAIN' && item.changeType !== 'GAIN') return false;
      if (filter === 'LOSE' && item.changeType !== 'LOSE') return false;
      if (filter === 'RETAINED' && item.changeType !== 'RETAINED') return false;

      if (q) {
        const hit =
          item.name.toLowerCase().includes(q) ||
          (item.alias || '').toLowerCase().includes(q) ||
          (item.email || '').toLowerCase().includes(q) ||
          item.department.toLowerCase().includes(q) ||
          item.title.toLowerCase().includes(q) ||
          item.lifecycleState.toLowerCase().includes(q) ||
          item.sources.some((s) => s.toLowerCase().includes(q)) ||
          item.reasons.some((r) => r.toLowerCase().includes(q));
        if (!hit) return false;
      }

      return true;
    });

    const field = this.sortField();
    const dir = this.sortDir() === 'asc' ? 1 : -1;

    return [...filtered].sort((a, b) => {
      if (field === 'changeType') {
        const rank = { LOSE: 0, GAIN: 1, RETAINED: 2 };
        const diff = rank[a.changeType] - rank[b.changeType];
        if (diff !== 0) return diff * dir;
        return a.name.localeCompare(b.name) * dir;
      }

      const va = String(a[field] ?? '');
      const vb = String(b[field] ?? '');
      return va.localeCompare(vb) * dir;
    });
  });

  readonly totalPages = computed<number>(() => {
    const total = this.filteredIdentities().length;
    const size = this.pageSize();
    return Math.max(1, Math.ceil(total / size));
  });

  readonly pagedIdentities = computed<EvaluatedIdentity[]>(() => {
    const page = Math.min(this.currentPage(), this.totalPages());
    const size = this.pageSize();
    const start = (page - 1) * size;
    return this.filteredIdentities().slice(start, start + size);
  });

  readonly selectedCount = computed<number>(() => {
    return this.refresherService.evaluatedIdentities().filter((i) => i.selected).length;
  });

  readonly allFilteredSelected = computed<boolean>(() => {
    const list = this.filteredIdentities();
    return list.length > 0 && list.every((i) => i.selected);
  });

  readonly hasActiveFilters = computed<boolean>(() => {
    return this.activeFilter() !== 'ALL_IMPACTED' || this.searchQuery().trim().length > 0;
  });

  constructor() {
    // Reset to page 1 when filters or page size change
    effect(() => {
      this.activeFilter();
      this.searchQuery();
      this.pageSize();
      this.currentPage.set(1);
    });
  }

  ngOnInit(): void {
    void this.refresherService.loadInitialData();
  }

  toggleRoleDropdown(): void {
    if (this.refresherService.loadingRoles() || this.refresherService.progress().running) {
      return;
    }
    const next = !this.roleDropdownOpen();
    this.roleDropdownOpen.set(next);
    if (next) {
      setTimeout(() => {
        this.roleSearchInputEl?.nativeElement.focus();
      }, 0);
    }
  }

  closeRoleDropdown(): void {
    this.roleDropdownOpen.set(false);
  }

  selectRole(role: RoleOption): void {
    this.roleDropdownOpen.set(false);
    this.roleSearch.set('');
    this.currentPage.set(1);
    void this.refresherService.evaluateRole(role.id, this.concurrency());
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.roleDropdownOpen()) return;
    const host = this.roleDropdownEl?.nativeElement;
    if (host && !host.contains(event.target as Node)) {
      this.closeRoleDropdown();
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.roleDropdownOpen()) {
      this.closeRoleDropdown();
    }
  }

  refreshRoles(): void {
    void this.refresherService.loadInitialData(true);
  }

  evaluateCurrentRole(): void {
    const id = this.refresherService.selectedRoleId();
    if (!id) return;
    this.closeRoleDropdown();
    this.currentPage.set(1);
    void this.refresherService.evaluateRole(id, this.concurrency());
  }

  cancelEvaluation(): void {
    this.refresherService.cancelEvaluation();
  }

  setFilter(filter: RoleImpactFilter): void {
    this.activeFilter.set(filter);
  }

  clearFilters(): void {
    this.activeFilter.set('ALL_IMPACTED');
    this.searchQuery.set('');
  }

  toggleSort(field: RoleSortField): void {
    if (this.sortField() === field) {
      this.sortDir.update((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      this.sortField.set(field);
      this.sortDir.set('asc');
    }
  }

  toggleSelectAllFiltered(checked: boolean): void {
    const ids = new Set(this.filteredIdentities().map((i) => i.id));
    this.refresherService.toggleSelectAll(ids, checked);
  }

  toggleRowSelection(item: EvaluatedIdentity): void {
    this.refresherService.toggleRowSelection(item.id);
  }

  openConfirmDispatch(mode: 'SELECTED' | 'ALL_IMPACTED'): void {
    const all = this.refresherService.evaluatedIdentities();
    const targets =
      mode === 'SELECTED'
        ? all.filter((i) => i.selected)
        : all.filter((i) => i.changeType === 'GAIN' || i.changeType === 'LOSE');

    if (targets.length === 0) return;

    let gainCount = 0;
    let loseCount = 0;
    let retainedCount = 0;
    for (const t of targets) {
      if (t.changeType === 'GAIN') gainCount++;
      else if (t.changeType === 'LOSE') loseCount++;
      else retainedCount++;
    }

    this.confirmDispatch.set({
      mode,
      title:
        mode === 'ALL_IMPACTED'
          ? `Refresh All Impacted Identities (${targets.length})`
          : `Apply & Refresh Selected Identities (${targets.length})`,
      identityIds: targets.map((t) => t.id),
      gainCount,
      loseCount,
      retainedCount,
    });
  }

  openSingleConfirm(item: EvaluatedIdentity): void {
    this.confirmDispatch.set({
      mode: 'SINGLE',
      title: `Refresh Identity "${item.name}"`,
      identityIds: [item.id],
      gainCount: item.changeType === 'GAIN' ? 1 : 0,
      loseCount: item.changeType === 'LOSE' ? 1 : 0,
      retainedCount: item.changeType === 'RETAINED' ? 1 : 0,
      singleName: item.name,
    });
  }

  closeConfirmDispatch(): void {
    if (!this.refresherService.isProcessing()) {
      this.confirmDispatch.set(null);
    }
  }

  async executeConfirmDispatch(): Promise<void> {
    const ctx = this.confirmDispatch();
    if (!ctx || ctx.identityIds.length === 0) return;

    try {
      const result = await this.refresherService.processIdentities(ctx.identityIds);
      this.confirmDispatch.set(null);
      this.messageService.add({
        severity: 'success',
        summary: 'Identity Processing Dispatched',
        detail: `Queued ${result.count} identity/identities across ${result.batches} batch(es).`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to dispatch refresh.';
      this.messageService.add({
        severity: 'error',
        summary: 'Dispatch Failed',
        detail: msg,
      });
    }
  }

  exportCsv(filteredOnly: boolean): void {
    const rows = filteredOnly
      ? this.filteredIdentities()
      : this.refresherService.evaluatedIdentities();
    if (rows.length === 0) return;

    const filename = this.refresherService.exportCsv(rows, filteredOnly ? 'Filtered' : 'All');
    this.messageService.add({
      severity: 'success',
      summary: 'CSV Export Ready',
      detail: `Downloaded ${rows.length.toLocaleString()} rows to ${filename}`,
    });
  }

  exportJson(): void {
    const rows = this.filteredIdentities();
    if (rows.length === 0) return;

    const filename = this.refresherService.exportJson(rows);
    this.messageService.add({
      severity: 'success',
      summary: 'JSON Export Ready',
      detail: `Downloaded ${rows.length.toLocaleString()} rows to ${filename}`,
    });
  }

  initials(name: string): string {
    return (name || '')
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('');
  }

  formatReasonText(reason: string): string {
    return reason.replace(/^(MATCH|MISMATCH|PASS|FAIL):\s*/, '');
  }

  isReasonFail(reason: string): boolean {
    return reason.startsWith('MISMATCH') || reason.startsWith('FAIL');
  }

  prevPage(): void {
    this.currentPage.update((p) => Math.max(1, p - 1));
  }

  nextPage(): void {
    this.currentPage.update((p) => Math.min(this.totalPages(), p + 1));
  }
}

function formatCriteriaSummary(
  node: RawCriteriaNode | null | undefined,
  sourcesMap: Map<string, string>
): string {
  if (!node) return 'No assignment criteria configured (Empty)';
  const op = (node.operation || '').toUpperCase();

  if (op === 'AND' || op === 'OR') {
    const children = node.children || [];
    if (children.length === 0) return `Empty ${op}`;
    const parts = children.map((c) => `(${formatCriteriaSummary(c, sourcesMap)})`);
    return parts.join(` ${op} `);
  }

  const prop = (node.key?.property || '').replace(/^attributes?\./i, '');
  const type = node.key?.type || 'IDENTITY';
  const sourceId = node.key?.sourceId;
  const sourceName = sourceId ? sourcesMap.get(sourceId) || sourceId : '';
  const vals: string[] =
    node.values && node.values.length > 0
      ? node.values
      : node.stringValue != null
      ? [node.stringValue]
      : [];

  const valStr =
    vals.length > 1 ? `(${vals.map((v) => `"${v}"`).join(' OR ')})` : `"${vals[0] ?? ''}"`;

  if (type === 'ACCOUNT' || type === 'ENTITLEMENT') {
    const prefix = type === 'ENTITLEMENT' ? 'Entitlement' : 'Account';
    return `${prefix}[${sourceName || 'Source'}].${prop} ${op} ${valStr}`;
  }
  return `Identity.${prop} ${op} ${valStr}`;
}
