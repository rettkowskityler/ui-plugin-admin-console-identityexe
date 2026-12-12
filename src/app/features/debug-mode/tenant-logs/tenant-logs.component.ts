import { CommonModule } from '@angular/common';
import {
  Component,
  computed,
  effect,
  EventEmitter,
  HostListener,
  inject,
  OnDestroy,
  OnInit,
  Output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { TooltipModule } from 'primeng/tooltip';
import { parseTimestampToMs } from './tenant-logs-mappers.util';
import {
  AuditEventLens,
  AuditEventLogEntry,
  AutomationLogEntry,
  CloudActivityEntry,
  IdentityHistoryEventEntry,
  IdentityPickerOption,
  SaaSLogEntry,
  SaaSLogQueryFilter,
  TenantLogsTab,
  UnifiedLogEntry,
  UnifiedLogOrigin,
  VaHealthLogEntry,
} from './tenant-logs.models';
import { TenantLogsService } from './tenant-logs.service';

export interface SelectOption<T = string> {
  label: string;
  value: T;
  badge?: string;
}

@Component({
  selector: 'app-tenant-logs',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, DialogModule, TooltipModule],
  templateUrl: './tenant-logs.component.html',
  styleUrl: './tenant-logs.component.scss',
})
export class TenantLogsComponent implements OnInit, OnDestroy {
  protected readonly logsService = inject(TenantLogsService);
  private readonly messageService = inject(MessageService);
  protected readonly Math = Math;

  @Output() backToExplorer = new EventEmitter<void>();

  // Top-Level Sub-Tab (defaults to live Audit Events so every tenant has immediate telemetry)
  readonly activeTab = signal<TenantLogsTab>('audit');

  // Shared Dropdown Controller (zero native <select> elements)
  readonly openDropdownKey = signal<string | null>(null);
  readonly pageSizeOptions: readonly number[] = [25, 50, 100, 250];

  readonly timeRangeOptions: readonly SelectOption<'15m' | '1h' | '6h' | '24h' | '7d'>[] = [
    { label: 'Last 15 Minutes', value: '15m' },
    { label: 'Last 1 Hour', value: '1h' },
    { label: 'Last 6 Hours', value: '6h' },
    { label: 'Last 24 Hours', value: '24h' },
    { label: 'Last 7 Days', value: '7d' },
  ];

  // -------------------------------------------------------------------------
  // 1. Audit & Security Event Logs (`POST /search/v1` events index)
  // -------------------------------------------------------------------------
  readonly auditTimeRange = signal<'15m' | '1h' | '6h' | '24h' | '7d'>('24h');
  readonly auditLens = signal<AuditEventLens>('all');
  readonly auditTypeFilter = signal<string>('');
  readonly auditTrackingNumber = signal<string>('');
  readonly auditSearchText = signal<string>('');
  readonly auditErrorsOnly = signal<boolean>(false);
  readonly auditLiveTail = signal<boolean>(false);
  readonly auditPageSize = signal<number>(50);
  readonly auditCurrentPage = signal<number>(1);
  private auditTailTimer: ReturnType<typeof setInterval> | null = null;

  readonly auditLensOptions: readonly { label: string; value: AuditEventLens }[] = [
    { label: 'All Events', value: 'all' },
    { label: 'Failed / Warn', value: 'failed' },
    { label: 'Admin Config', value: 'admin-config' },
    { label: 'Auth & Tokens', value: 'auth' },
    { label: 'Lifecycle', value: 'lifecycle' },
  ];

  readonly auditTypeOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Event Types', value: '' }];
    for (const r of this.logsService.auditEvents()) {
      if (r.type && !seen.has(r.type)) {
        seen.add(r.type);
        opts.push({ label: r.type, value: r.type });
      }
    }
    return opts;
  });

  readonly filteredAuditEvents = computed<AuditEventLogEntry[]>(() => {
    const rows = this.logsService.auditEvents();
    const q = this.auditSearchText().trim().toLowerCase();
    const tf = this.auditTypeFilter();
    const tn = this.auditTrackingNumber().trim().toLowerCase();
    const errOnly = this.auditErrorsOnly();
    return rows.filter((r) => {
      if (errOnly && r.level !== 'ERROR') return false;
      if (tf && r.type !== tf) return false;
      if (tn && !r.trackingNumber.toLowerCase().includes(tn)) return false;
      if (q) {
        const hit =
          r.name.toLowerCase().includes(q) ||
          r.technicalName.toLowerCase().includes(q) ||
          r.type.toLowerCase().includes(q) ||
          r.actorName.toLowerCase().includes(q) ||
          r.targetName.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q) ||
          r.trackingNumber.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  });

  readonly auditSummary = computed(() => {
    const rows = this.filteredAuditEvents();
    let errorCount = 0;
    let warnCount = 0;
    const actors = new Set<string>();
    const types = new Set<string>();
    for (const r of rows) {
      if (r.level === 'ERROR') errorCount++;
      else if (r.level === 'WARN') warnCount++;
      if (r.actorName) actors.add(r.actorName);
      if (r.type) types.add(r.type);
    }
    return {
      total: rows.length,
      errorCount,
      warnCount,
      actorCount: actors.size,
      typeCount: types.size,
    };
  });

  readonly auditTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredAuditEvents().length / this.auditPageSize()));
  });

  readonly pagedAuditEvents = computed<AuditEventLogEntry[]>(() => {
    const page = Math.min(this.auditCurrentPage(), this.auditTotalPages());
    const size = this.auditPageSize();
    const start = (page - 1) * size;
    return this.filteredAuditEvents().slice(start, start + size);
  });

  // -------------------------------------------------------------------------
  // 2. SaaS Logs Filters & UI State
  // -------------------------------------------------------------------------
  readonly saasTimeRange = signal<'15m' | '1h' | '6h' | '24h' | '7d'>('1h');
  readonly saasSourceSearch = signal<string>('');
  readonly saasSelectedSourceId = signal<string>('');
  readonly saasComponent = signal<string>('connector');
  readonly saasEvent = signal<string>('');
  readonly saasLevels = signal<string[]>([]);
  readonly saasRequestId = signal<string>('');
  readonly saasSearchText = signal<string>('');
  readonly saasErrorsOnly = signal<boolean>(false);
  readonly saasLiveTail = signal<boolean>(false);
  readonly saasPageSize = signal<number>(50);
  readonly saasCurrentPage = signal<number>(1);
  private saasTailTimer: ReturnType<typeof setInterval> | null = null;

  readonly componentOptions: readonly SelectOption<string>[] = [
    { label: 'connector (SaaS Connectors)', value: 'connector' },
    { label: 'All Components', value: '' },
    { label: 'customizer (Connector Customizers)', value: 'customizer' },
  ];

  readonly eventOptions: readonly SelectOption<string>[] = [
    { label: 'All Events', value: '' },
    { label: 'invokeCommand', value: 'invokeCommand' },
    { label: 'connectorMessage', value: 'connectorMessage' },
    { label: 'commandOutcome', value: 'commandOutcome' },
  ];

  readonly levelChoices: readonly string[] = ['INFO', 'WARN', 'ERROR', 'DEBUG'];

  readonly filteredSaasSources = computed(() => {
    const q = this.saasSourceSearch().trim().toLowerCase();
    const list = this.logsService.saasSources();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.type.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
    );
  });

  readonly selectedSaasSourceLabel = computed<string>(() => {
    const id = this.saasSelectedSourceId();
    if (!id) return 'All Sources';
    return this.logsService.saasSources().find((s) => s.id === id)?.name || id;
  });

  readonly filteredSaasLogs = computed<SaaSLogEntry[]>(() => {
    const rows = this.logsService.saasLogs();
    const q = this.saasSearchText().trim().toLowerCase();
    const errOnly = this.saasErrorsOnly();
    if (!q && !errOnly) return rows;
    return rows.filter((r) => {
      if (errOnly && r.level !== 'ERROR' && r.level !== 'FATAL') return false;
      if (!q) return true;
      return (
        r.displayMessage.toLowerCase().includes(q) ||
        r.sourceName.toLowerCase().includes(q) ||
        r.commandType.toLowerCase().includes(q) ||
        r.event.toLowerCase().includes(q) ||
        r.requestID.toLowerCase().includes(q) ||
        r.level.toLowerCase().includes(q)
      );
    });
  });

  readonly saasTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredSaasLogs().length / this.saasPageSize()));
  });

  readonly pagedSaasLogs = computed<SaaSLogEntry[]>(() => {
    const page = Math.min(this.saasCurrentPage(), this.saasTotalPages());
    const size = this.saasPageSize();
    const start = (page - 1) * size;
    return this.filteredSaasLogs().slice(start, start + size);
  });

  readonly saasSummary = computed(() => {
    const rows = this.filteredSaasLogs();
    let errorCount = 0;
    let warnCount = 0;
    const reqIds = new Set<string>();
    const sources = new Set<string>();

    for (const r of rows) {
      if (r.level === 'ERROR' || r.level === 'FATAL') errorCount++;
      else if (r.level === 'WARN') warnCount++;
      if (r.requestID) reqIds.add(r.requestID);
      if (r.sourceName && r.sourceName !== '-') sources.add(r.sourceName);
    }

    return {
      total: rows.length,
      errorCount,
      warnCount,
      uniqueRequests: reqIds.size,
      uniqueSources: sources.size,
    };
  });

  // -------------------------------------------------------------------------
  // 3. Shared Severity Options (Used in Unified Timeline)
  // -------------------------------------------------------------------------
  readonly unifiedLevelOptions: readonly SelectOption<string>[] = [
    { label: 'All Levels', value: 'ALL' },
    { label: 'ERROR / FATAL', value: 'ERROR' },
    { label: 'WARN & Above', value: 'WARN' },
    { label: 'INFO Only', value: 'INFO' },
    { label: 'DEBUG Only', value: 'DEBUG' },
    { label: 'TRACE Only', value: 'TRACE' },
  ];

  // -------------------------------------------------------------------------
  // 4. Cloud Tasks, Account Activities & Access Requests State (Live Read-Only)
  // -------------------------------------------------------------------------
  readonly cloudClusterFilter = signal<string>('ALL');
  readonly cloudSourceFilter = signal<string>('ALL');
  readonly cloudKindFilter = signal<'ALL' | 'task' | 'activity' | 'access-request'>('ALL');
  readonly cloudSeverityFilter = signal<'ALL' | 'ISSUES' | 'ERROR'>('ALL');
  readonly cloudSearch = signal<string>('');
  readonly cloudPageSize = signal<number>(50);
  readonly cloudCurrentPage = signal<number>(1);

  readonly cloudKindOptions: readonly SelectOption<'ALL' | 'task' | 'activity' | 'access-request'>[] = [
    { label: 'Tasks, Activities & Requests', value: 'ALL' },
    { label: 'Tasks Only', value: 'task' },
    { label: 'Account Activities Only', value: 'activity' },
    { label: 'Access Requests Only', value: 'access-request' },
  ];

  readonly cloudSeverityOptions: readonly SelectOption<'ALL' | 'ISSUES' | 'ERROR'>[] = [
    { label: 'All Severities', value: 'ALL' },
    { label: 'Errors & Warnings', value: 'ISSUES' },
    { label: 'Errors Only', value: 'ERROR' },
  ];

  readonly cloudClusterOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Clusters', value: 'ALL' }];
    for (const r of this.logsService.cloudEntries()) {
      const val = r.clusterName || '-';
      if (val && val !== '-' && !seen.has(val)) {
        seen.add(val);
        opts.push({ label: val, value: val });
      }
    }
    return opts;
  });

  readonly cloudSourceOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Sources', value: 'ALL' }];
    for (const r of this.logsService.cloudEntries()) {
      if (r.sourceName && r.sourceName !== '-' && !seen.has(r.sourceName)) {
        seen.add(r.sourceName);
        opts.push({ label: r.sourceName, value: r.sourceName });
      }
    }
    return opts;
  });

  readonly filteredCloudEntries = computed<CloudActivityEntry[]>(() => {
    const rows = this.logsService.cloudEntries();
    const cl = this.cloudClusterFilter();
    const src = this.cloudSourceFilter();
    const kind = this.cloudKindFilter();
    const sev = this.cloudSeverityFilter();
    const q = this.cloudSearch().trim().toLowerCase();

    return rows.filter((r) => {
      if (cl !== 'ALL' && r.clusterName !== cl) return false;
      if (src !== 'ALL' && r.sourceName !== src) return false;
      if (kind !== 'ALL' && r.kind !== kind) return false;
      if (sev === 'ERROR' && r.level !== 'ERROR') return false;
      if (sev === 'ISSUES' && r.level !== 'ERROR' && r.level !== 'WARN') return false;
      if (q) {
        const hit =
          r.type.toLowerCase().includes(q) ||
          r.sourceName.toLowerCase().includes(q) ||
          r.clusterName.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q) ||
          r.identityName.toLowerCase().includes(q) ||
          r.requestId.toLowerCase().includes(q) ||
          r.status.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  });

  readonly cloudSummary = computed(() => {
    const rows = this.filteredCloudEntries();
    let errorCount = 0;
    let warnCount = 0;
    const sources = new Set<string>();
    const clusters = new Set<string>();
    for (const r of rows) {
      if (r.level === 'ERROR') errorCount++;
      else if (r.level === 'WARN') warnCount++;
      if (r.sourceName && r.sourceName !== '-') sources.add(r.sourceName);
      if (r.clusterName && r.clusterName !== '-') clusters.add(r.clusterName);
    }
    return {
      total: rows.length,
      errorCount,
      warnCount,
      sourceCount: sources.size,
      clusterCount: clusters.size,
    };
  });

  readonly cloudTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredCloudEntries().length / this.cloudPageSize()));
  });

  readonly pagedCloudEntries = computed<CloudActivityEntry[]>(() => {
    const page = Math.min(this.cloudCurrentPage(), this.cloudTotalPages());
    const size = this.cloudPageSize();
    const start = (page - 1) * size;
    return this.filteredCloudEntries().slice(start, start + size);
  });

  // -------------------------------------------------------------------------
  // 5. Automation Logs (Workflow Executions & Event Triggers)
  // -------------------------------------------------------------------------
  readonly autoSelectedWorkflowId = signal<string>('');
  readonly autoKindFilter = signal<'ALL' | 'workflow' | 'trigger'>('ALL');
  readonly autoSeverityFilter = signal<'ALL' | 'ISSUES' | 'ERROR'>('ALL');
  readonly autoSearch = signal<string>('');
  readonly autoWorkflowSearch = signal<string>('');
  readonly autoPageSize = signal<number>(50);
  readonly autoCurrentPage = signal<number>(1);
  readonly tracingEntry = signal<AutomationLogEntry | null>(null);

  readonly autoKindOptions: readonly SelectOption<'ALL' | 'workflow' | 'trigger'>[] = [
    { label: 'Workflows & Triggers', value: 'ALL' },
    { label: 'Workflow Runs Only', value: 'workflow' },
    { label: 'Event Triggers Only', value: 'trigger' },
  ];

  readonly filteredWorkflowOptions = computed(() => {
    const q = this.autoWorkflowSearch().trim().toLowerCase();
    const list = this.logsService.workflows();
    if (!q) return list;
    return list.filter(
      (w) => w.name.toLowerCase().includes(q) || w.triggerType.toLowerCase().includes(q)
    );
  });

  readonly selectedWorkflowLabel = computed<string>(() => {
    const id = this.autoSelectedWorkflowId();
    if (!id) return 'All Active Workflows';
    return this.logsService.workflows().find((w) => w.id === id)?.name || id;
  });

  readonly filteredAutomationEntries = computed<AutomationLogEntry[]>(() => {
    const rows = this.logsService.automationEntries();
    const wfId = this.autoSelectedWorkflowId();
    const kind = this.autoKindFilter();
    const sev = this.autoSeverityFilter();
    const q = this.autoSearch().trim().toLowerCase();

    return rows.filter((r) => {
      if (wfId && r.kind === 'workflow' && r.workflowId !== wfId) return false;
      if (kind !== 'ALL' && r.kind !== kind) return false;
      if (sev === 'ERROR' && r.level !== 'ERROR') return false;
      if (sev === 'ISSUES' && r.level !== 'ERROR' && r.level !== 'WARN') return false;
      if (q) {
        const hit =
          r.name.toLowerCase().includes(q) ||
          r.status.toLowerCase().includes(q) ||
          r.triggerType.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q) ||
          r.requestId.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  });

  readonly automationSummary = computed(() => {
    const wfs = this.logsService.workflows();
    const enabledCount = wfs.filter((w) => w.enabled).length;
    const rows = this.filteredAutomationEntries();
    let errorCount = 0;
    let triggerCount = 0;
    let wfRunCount = 0;
    for (const r of rows) {
      if (r.level === 'ERROR') errorCount++;
      if (r.kind === 'trigger') triggerCount++;
      else wfRunCount++;
    }
    return {
      total: rows.length,
      errorCount,
      wfRunCount,
      triggerCount,
      totalWorkflows: wfs.length,
      enabledWorkflows: enabledCount,
    };
  });

  readonly autoTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredAutomationEntries().length / this.autoPageSize()));
  });

  readonly pagedAutomationEntries = computed<AutomationLogEntry[]>(() => {
    const page = Math.min(this.autoCurrentPage(), this.autoTotalPages());
    const size = this.autoPageSize();
    const start = (page - 1) * size;
    return this.filteredAutomationEntries().slice(start, start + size);
  });

  // -------------------------------------------------------------------------
  // 6. Per-Identity Historical Event Logs
  // -------------------------------------------------------------------------
  readonly identitySearchInput = signal<string>('');
  readonly identityEventTypeFilter = signal<string>('ALL');
  readonly identityEventsSearch = signal<string>('');
  readonly identityPageSize = signal<number>(50);
  readonly identityCurrentPage = signal<number>(1);

  readonly identityEventTypeOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Event Types', value: 'ALL' }];
    for (const ev of this.logsService.identityEvents()) {
      if (ev.eventType && !seen.has(ev.eventType)) {
        seen.add(ev.eventType);
        opts.push({ label: ev.eventType, value: ev.eventType });
      }
    }
    return opts;
  });

  readonly filteredIdentityEvents = computed<IdentityHistoryEventEntry[]>(() => {
    const rows = this.logsService.identityEvents();
    const et = this.identityEventTypeFilter();
    const q = this.identityEventsSearch().trim().toLowerCase();
    return rows.filter((r) => {
      if (et !== 'ALL' && r.eventType !== et) return false;
      if (q) {
        const hit =
          r.eventType.toLowerCase().includes(q) ||
          r.displayName.toLowerCase().includes(q) ||
          r.sourceName.toLowerCase().includes(q) ||
          r.attribute.toLowerCase().includes(q) ||
          r.value.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  });

  readonly identitySummary = computed(() => {
    const rows = this.filteredIdentityEvents();
    const sources = new Set<string>();
    const types = new Set<string>();
    let changesOrRemovals = 0;
    for (const r of rows) {
      if (r.sourceName && r.sourceName !== '-') sources.add(r.sourceName);
      if (r.eventType) types.add(r.eventType);
      if (r.level !== 'INFO') changesOrRemovals++;
    }
    return {
      total: rows.length,
      sourcesCount: sources.size,
      typesCount: types.size,
      changesOrRemovals,
    };
  });

  readonly identityTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredIdentityEvents().length / this.identityPageSize()));
  });

  readonly pagedIdentityEvents = computed<IdentityHistoryEventEntry[]>(() => {
    const page = Math.min(this.identityCurrentPage(), this.identityTotalPages());
    const size = this.identityPageSize();
    const start = (page - 1) * size;
    return this.filteredIdentityEvents().slice(start, start + size);
  });

  // -------------------------------------------------------------------------
  // 7. VA Health & Process Diagnostics Logs
  // -------------------------------------------------------------------------
  readonly vaHealthClusterFilter = signal<string>('ALL');
  readonly vaHealthCategoryFilter = signal<'ALL' | 'status' | 'process' | 'indicator' | 'change'>('ALL');
  readonly vaHealthSeverityFilter = signal<'ALL' | 'ISSUES' | 'ERROR'>('ALL');
  readonly vaHealthSearch = signal<string>('');
  readonly vaHealthPageSize = signal<number>(50);
  readonly vaHealthCurrentPage = signal<number>(1);

  readonly vaHealthCategoryOptions: readonly SelectOption<
    'ALL' | 'status' | 'process' | 'indicator' | 'change'
  >[] = [
    { label: 'All Diagnostics', value: 'ALL' },
    { label: 'VA Node Status', value: 'status' },
    { label: 'VA Processes', value: 'process' },
    { label: 'Health Indicators', value: 'indicator' },
    { label: 'Detected Changes', value: 'change' },
  ];

  readonly vaHealthClusterOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Clusters', value: 'ALL' }];
    for (const e of this.logsService.vaHealthEntries()) {
      if (e.clusterName && !seen.has(e.clusterName)) {
        seen.add(e.clusterName);
        opts.push({ label: e.clusterName, value: e.clusterName });
      }
    }
    return opts;
  });

  readonly filteredVaHealthEntries = computed<VaHealthLogEntry[]>(() => {
    const rows = this.logsService.vaHealthEntries();
    const cl = this.vaHealthClusterFilter();
    const cat = this.vaHealthCategoryFilter();
    const sev = this.vaHealthSeverityFilter();
    const q = this.vaHealthSearch().trim().toLowerCase();

    return rows.filter((r) => {
      if (cl !== 'ALL' && r.clusterName !== cl) return false;
      if (cat !== 'ALL' && r.category !== cat) return false;
      if (sev === 'ERROR' && r.level !== 'ERROR') return false;
      if (sev === 'ISSUES' && r.level !== 'ERROR' && r.level !== 'WARN') return false;
      if (q) {
        const hit =
          r.vaIp.toLowerCase().includes(q) ||
          r.clusterName.toLowerCase().includes(q) ||
          r.component.toLowerCase().includes(q) ||
          r.status.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  });

  readonly vaHealthSummary = computed(() => {
    const rows = this.filteredVaHealthEntries();
    let errorCount = 0;
    let warnCount = 0;
    let changeCount = 0;
    const vaIps = new Set<string>();
    for (const r of rows) {
      if (r.level === 'ERROR') errorCount++;
      else if (r.level === 'WARN') warnCount++;
      if (r.category === 'change') changeCount++;
      if (r.vaIp) vaIps.add(r.vaIp);
    }
    return {
      total: rows.length,
      errorCount,
      warnCount,
      changeCount,
      vaCount: vaIps.size,
    };
  });

  readonly vaHealthTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredVaHealthEntries().length / this.vaHealthPageSize()));
  });

  readonly pagedVaHealthEntries = computed<VaHealthLogEntry[]>(() => {
    const page = Math.min(this.vaHealthCurrentPage(), this.vaHealthTotalPages());
    const size = this.vaHealthPageSize();
    const start = (page - 1) * size;
    return this.filteredVaHealthEntries().slice(start, start + size);
  });

  // -------------------------------------------------------------------------
  // 8. Unified Correlated Timeline State (All 6 Live Streams)
  // -------------------------------------------------------------------------
  readonly unifiedOrigins = signal<UnifiedLogOrigin[]>([
    'audit',
    'saas',
    'cloud',
    'automation',
    'identity',
  ]);
  readonly unifiedClusterFilter = signal<string>('ALL');
  readonly unifiedVaFilter = signal<string>('ALL');
  readonly unifiedLevelFilter = signal<string>('ALL');
  readonly unifiedRequestId = signal<string>('');
  readonly unifiedSearch = signal<string>('');
  readonly unifiedWindowCenterMs = signal<number | null>(null);
  readonly unifiedLiveTail = signal<boolean>(false);
  readonly unifiedPageSize = signal<number>(50);
  readonly unifiedCurrentPage = signal<number>(1);
  private unifiedTailTimer: ReturnType<typeof setInterval> | null = null;

  readonly allUnifiedEntries = computed<UnifiedLogEntry[]>(() => {
    const saasSourceCluster = new Map<string, string>();
    for (const s of this.logsService.saasSources()) {
      if (s.clusterName) saasSourceCluster.set(s.id, s.clusterName);
    }

    const out: UnifiedLogEntry[] = [];

    for (const a of this.logsService.auditEvents()) {
      out.push({
        id: `u-audit-${a.id}`,
        origin: 'audit',
        timestamp: a.timestamp,
        timestampMs: a.timestampMs,
        level: a.level,
        clusterName: saasSourceCluster.get(a.sourceId) || a.stack || 'Search Events',
        vaHost: a.actorName || 'ISC Event',
        sourceName: a.targetName || '-',
        eventOrLogger: a.technicalName || a.type || '-',
        requestId: a.trackingNumber,
        message: a.summary,
        stackTrace: '',
        raw: a.raw,
      });
    }

    for (const s of this.logsService.saasLogs()) {
      out.push({
        id: `u-saas-${s.id}`,
        origin: 'saas',
        timestamp: s.timestamp,
        timestampMs: parseTimestampToMs(s.timestamp),
        level: s.level || 'INFO',
        clusterName: saasSourceCluster.get(s.sourceId || s.targetID) || 'SaaS Cloud',
        vaHost: 'SaaS Runner',
        sourceName: s.sourceName,
        eventOrLogger: s.event || s.component || '-',
        requestId: s.requestID,
        message: s.displayMessage,
        stackTrace: '',
        raw: s.raw,
      });
    }

    for (const k of this.logsService.cloudEntries()) {
      out.push({
        id: `u-cloud-${k.id}`,
        origin: 'cloud',
        timestamp: k.timestamp,
        timestampMs: k.timestampMs,
        level: k.level,
        clusterName: k.clusterName || 'Cloud',
        vaHost:
          k.kind === 'task'
            ? 'Cloud Task'
            : k.kind === 'access-request'
            ? 'Access Request'
            : 'Account Activity',
        sourceName: k.sourceName,
        eventOrLogger: k.type,
        requestId: k.requestId,
        message: k.summary,
        stackTrace: k.messages.length > 1 ? k.messages.join('\n') : '',
        raw: k.raw,
      });
    }

    for (const au of this.logsService.automationEntries()) {
      out.push({
        id: `u-auto-${au.id}`,
        origin: 'automation',
        timestamp: au.timestamp,
        timestampMs: au.timestampMs,
        level: au.level,
        clusterName: au.kind === 'workflow' ? 'Workflow Engine' : 'Event Triggers',
        vaHost: au.triggerType || au.kind,
        sourceName: au.name,
        eventOrLogger: au.status,
        requestId: au.requestId,
        message: au.summary,
        stackTrace: '',
        raw: au.raw,
      });
    }

    for (const ih of this.logsService.identityEvents()) {
      out.push({
        id: `u-id-${ih.id}`,
        origin: 'identity',
        timestamp: ih.timestamp,
        timestampMs: ih.timestampMs,
        level: ih.level,
        clusterName: 'Identity History',
        vaHost: ih.identityName,
        sourceName: ih.sourceName,
        eventOrLogger: ih.eventType,
        requestId: ih.identityId,
        message: ih.summary,
        stackTrace: '',
        raw: ih.raw,
      });
    }

    for (const vh of this.logsService.vaHealthEntries()) {
      out.push({
        id: `u-vh-${vh.id}`,
        origin: 'va-health',
        timestamp: vh.timestamp,
        timestampMs: vh.timestampMs,
        level: vh.level,
        clusterName: vh.clusterName,
        vaHost: vh.vaIp,
        sourceName: vh.component,
        eventOrLogger: vh.category,
        requestId: vh.vaId,
        message: vh.summary,
        stackTrace: '',
        raw: vh.raw,
      });
    }

    out.sort((a, b) => b.timestampMs - a.timestampMs);
    return out;
  });

  readonly unifiedClusterOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Clusters / Origins', value: 'ALL' }];
    for (const r of this.allUnifiedEntries()) {
      if (r.clusterName && !seen.has(r.clusterName)) {
        seen.add(r.clusterName);
        opts.push({ label: r.clusterName, value: r.clusterName });
      }
    }
    return opts;
  });

  readonly unifiedVaOptions = computed<SelectOption<string>[]>(() => {
    const seen = new Set<string>();
    const opts: SelectOption<string>[] = [{ label: 'All Nodes / Actors', value: 'ALL' }];
    for (const r of this.allUnifiedEntries()) {
      if (r.vaHost && !seen.has(r.vaHost)) {
        seen.add(r.vaHost);
        opts.push({ label: r.vaHost, value: r.vaHost });
      }
    }
    return opts;
  });

  readonly filteredUnifiedEntries = computed<UnifiedLogEntry[]>(() => {
    const rows = this.allUnifiedEntries();
    const origins = this.unifiedOrigins();
    const cl = this.unifiedClusterFilter();
    const va = this.unifiedVaFilter();
    const lvl = this.unifiedLevelFilter();
    const req = this.unifiedRequestId().trim().toLowerCase();
    const q = this.unifiedSearch().trim().toLowerCase();
    const winMs = this.unifiedWindowCenterMs();
    const windowRadiusMs = 2 * 60_000;

    return rows.filter((r) => {
      if (!origins.includes(r.origin)) return false;
      if (cl !== 'ALL' && r.clusterName !== cl) return false;
      if (va !== 'ALL' && r.vaHost !== va) return false;
      if (lvl !== 'ALL') {
        if (lvl === 'WARN' && r.level !== 'WARN' && r.level !== 'ERROR' && r.level !== 'FATAL') {
          return false;
        }
        if (lvl === 'ERROR' && r.level !== 'ERROR' && r.level !== 'FATAL') return false;
        if (lvl !== 'WARN' && lvl !== 'ERROR' && r.level !== lvl) return false;
      }
      if (winMs !== null) {
        if (!r.timestampMs || Math.abs(r.timestampMs - winMs) > windowRadiusMs) {
          return false;
        }
      }
      if (
        req &&
        !r.requestId.toLowerCase().includes(req) &&
        !r.message.toLowerCase().includes(req)
      ) {
        return false;
      }
      if (q) {
        const hit =
          r.message.toLowerCase().includes(q) ||
          r.stackTrace.toLowerCase().includes(q) ||
          r.sourceName.toLowerCase().includes(q) ||
          r.clusterName.toLowerCase().includes(q) ||
          r.vaHost.toLowerCase().includes(q) ||
          r.eventOrLogger.toLowerCase().includes(q) ||
          r.requestId.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  });

  readonly unifiedSummary = computed(() => {
    const rows = this.filteredUnifiedEntries();
    let errorCount = 0;
    const sources = new Set<string>();
    const origins = new Set<UnifiedLogOrigin>();
    for (const r of rows) {
      if (r.level === 'ERROR' || r.level === 'FATAL') errorCount++;
      if (r.sourceName && r.sourceName !== '-') sources.add(r.sourceName);
      origins.add(r.origin);
    }
    return {
      total: rows.length,
      errorCount,
      sourceCount: sources.size,
      activeOriginCount: origins.size,
    };
  });

  readonly unifiedTotalPages = computed<number>(() => {
    return Math.max(1, Math.ceil(this.filteredUnifiedEntries().length / this.unifiedPageSize()));
  });

  readonly pagedUnifiedEntries = computed<UnifiedLogEntry[]>(() => {
    const page = Math.min(this.unifiedCurrentPage(), this.unifiedTotalPages());
    const size = this.unifiedPageSize();
    const start = (page - 1) * size;
    return this.filteredUnifiedEntries().slice(start, start + size);
  });

  // -------------------------------------------------------------------------
  // Modal (Raw JSON Inspector)
  // -------------------------------------------------------------------------
  readonly inspectedJsonTitle = signal<string>('');
  readonly inspectedJsonBody = signal<string | null>(null);
  readonly inspectedStackTrace = signal<string>('');

  constructor() {
    effect(() => {
      this.auditSearchText();
      this.auditTypeFilter();
      this.auditTrackingNumber();
      this.auditErrorsOnly();
      this.auditPageSize();
      this.auditCurrentPage.set(1);
    });

    effect(() => {
      this.saasSearchText();
      this.saasErrorsOnly();
      this.saasPageSize();
      this.saasCurrentPage.set(1);
    });

    effect(() => {
      this.cloudClusterFilter();
      this.cloudSourceFilter();
      this.cloudKindFilter();
      this.cloudSeverityFilter();
      this.cloudSearch();
      this.cloudPageSize();
      this.cloudCurrentPage.set(1);
    });

    effect(() => {
      this.autoSelectedWorkflowId();
      this.autoKindFilter();
      this.autoSeverityFilter();
      this.autoSearch();
      this.autoPageSize();
      this.autoCurrentPage.set(1);
    });

    effect(() => {
      this.identityEventTypeFilter();
      this.identityEventsSearch();
      this.identityPageSize();
      this.identityCurrentPage.set(1);
    });

    effect(() => {
      this.vaHealthClusterFilter();
      this.vaHealthCategoryFilter();
      this.vaHealthSeverityFilter();
      this.vaHealthSearch();
      this.vaHealthPageSize();
      this.vaHealthCurrentPage.set(1);
    });

    effect(() => {
      this.unifiedOrigins();
      this.unifiedClusterFilter();
      this.unifiedVaFilter();
      this.unifiedLevelFilter();
      this.unifiedRequestId();
      this.unifiedSearch();
      this.unifiedWindowCenterMs();
      this.unifiedPageSize();
      this.unifiedCurrentPage.set(1);
    });
  }

  ngOnInit(): void {
    void this.logsService.loadSourcesAndClusters().then(() => {
      if (this.logsService.auditEvents().length === 0) {
        void this.runAuditQuery();
      }
      if (this.logsService.saasLogs().length === 0) {
        void this.runSaasQuery();
      }
      if (this.logsService.cloudEntries().length === 0) {
        void this.logsService.loadCloudTelemetry();
      }
      if (this.logsService.workflows().length === 0 && this.logsService.automationEntries().length === 0) {
        void this.logsService.loadAutomationLogs();
      }
    });
  }

  ngOnDestroy(): void {
    this.stopSaasTail();
    this.stopAuditTail();
    this.stopUnifiedTail();
  }

  switchTab(tab: TenantLogsTab): void {
    this.activeTab.set(tab);
    this.closeDropdowns();

    if (tab === 'audit' && this.logsService.auditEvents().length === 0 && !this.logsService.auditLoading()) {
      void this.runAuditQuery();
    } else if (tab === 'saas' && this.logsService.saasLogs().length === 0 && !this.logsService.saasLoading()) {
      void this.runSaasQuery();
    } else if (tab === 'cloud' && this.logsService.cloudEntries().length === 0 && !this.logsService.cloudLoading()) {
      void this.logsService.loadCloudTelemetry();
    } else if (
      tab === 'automation' &&
      this.logsService.workflows().length === 0 &&
      !this.logsService.automationLoading()
    ) {
      void this.logsService.loadAutomationLogs();
    } else if (tab === 'unified') {
      if (this.logsService.auditEvents().length === 0 && !this.logsService.auditLoading()) {
        void this.runAuditQuery();
      }
      if (this.logsService.saasLogs().length === 0 && !this.logsService.saasLoading()) {
        void this.runSaasQuery();
      }
      if (this.logsService.cloudEntries().length === 0 && !this.logsService.cloudLoading()) {
        void this.logsService.loadCloudTelemetry();
      }
      if (this.logsService.workflows().length === 0 && !this.logsService.automationLoading()) {
        void this.logsService.loadAutomationLogs(this.autoSelectedWorkflowId());
      }
    } else if (
      tab === 'identity' &&
      this.logsService.identityOptions().length === 0 &&
      !this.logsService.identitySearchLoading()
    ) {
      void this.logsService.searchIdentities('');
    }
  }

  refreshAllStreams(): void {
    void this.logsService.loadSourcesAndClusters(true);
    void this.runAuditQuery();
    void this.runSaasQuery();
    void this.logsService.loadCloudTelemetry();
    void this.logsService.loadAutomationLogs(this.autoSelectedWorkflowId());
    if (this.logsService.selectedIdentity()) {
      void this.logsService.loadIdentityHistoryEvents(this.logsService.selectedIdentity()!);
    }
  }

  // -------------------------------------------------------------------------
  // Dropdown Helpers
  // -------------------------------------------------------------------------

  toggleDropdown(key: string, event: MouseEvent): void {
    event.stopPropagation();
    this.openDropdownKey.update((curr) => (curr === key ? null : key));
  }

  closeDropdowns(): void {
    this.openDropdownKey.set(null);
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.openDropdownKey() !== null) {
      this.closeDropdowns();
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.openDropdownKey() !== null) {
      this.closeDropdowns();
    }
  }

  optionLabel<T>(options: readonly SelectOption<T>[], value: T): string {
    return options.find((o) => o.value === value)?.label ?? String(value);
  }

  private rangeMinutes(range: '15m' | '1h' | '6h' | '24h' | '7d'): number {
    const map: Record<string, number> = {
      '15m': 15,
      '1h': 60,
      '6h': 360,
      '24h': 1440,
      '7d': 10080,
    };
    return map[range] ?? 60;
  }

  // -------------------------------------------------------------------------
  // Audit Events Actions
  // -------------------------------------------------------------------------

  async runAuditQuery(): Promise<void> {
    this.closeDropdowns();
    this.auditCurrentPage.set(1);
    await this.logsService.queryAuditEvents({
      timeRangeMinutes: this.rangeMinutes(this.auditTimeRange()),
      lens: this.auditLens(),
      typeFilter: this.auditTypeFilter(),
      trackingNumber: this.auditTrackingNumber(),
    });
  }

  toggleAuditLiveTail(): void {
    if (this.auditLiveTail()) {
      this.stopAuditTail();
      return;
    }
    this.auditLiveTail.set(true);
    void this.runAuditQuery();
    this.auditTailTimer = setInterval(() => {
      if (!this.logsService.auditLoading()) {
        void this.logsService.queryAuditEvents(
          {
            timeRangeMinutes: 15,
            lens: this.auditLens(),
            typeFilter: this.auditTypeFilter(),
            trackingNumber: this.auditTrackingNumber(),
          },
          { prependLatest: true }
        );
      }
    }, 10_000);
  }

  private stopAuditTail(): void {
    this.auditLiveTail.set(false);
    if (this.auditTailTimer !== null) {
      clearInterval(this.auditTailTimer);
      this.auditTailTimer = null;
    }
  }

  clearAuditFilters(): void {
    this.auditTimeRange.set('24h');
    this.auditLens.set('all');
    this.auditTypeFilter.set('');
    this.auditTrackingNumber.set('');
    this.auditSearchText.set('');
    this.auditErrorsOnly.set(false);
    void this.runAuditQuery();
  }

  toggleAuditErrorsOnly(): void {
    this.auditErrorsOnly.update((curr) => !curr);
  }

  // -------------------------------------------------------------------------
  // SaaS Logs Actions
  // -------------------------------------------------------------------------

  selectTimeRange(val: '15m' | '1h' | '6h' | '24h' | '7d'): void {
    this.saasTimeRange.set(val);
    this.closeDropdowns();
  }

  selectSaasSource(id: string): void {
    this.saasSelectedSourceId.set(id);
    this.saasSourceSearch.set('');
    this.closeDropdowns();
  }

  selectSaasComponent(val: string): void {
    this.saasComponent.set(val);
    this.closeDropdowns();
  }

  selectSaasEvent(val: string): void {
    this.saasEvent.set(val);
    this.closeDropdowns();
  }

  toggleSaasLevel(level: string): void {
    this.saasLevels.update((curr) => {
      if (curr.includes(level)) return curr.filter((l) => l !== level);
      return [...curr, level];
    });
  }

  filterSaasByRequestId(reqId: string): void {
    this.saasRequestId.set(reqId);
    void this.runSaasQuery();
  }

  clearSaasFilters(): void {
    this.saasTimeRange.set('1h');
    this.saasSelectedSourceId.set('');
    this.saasComponent.set('connector');
    this.saasEvent.set('');
    this.saasLevels.set([]);
    this.saasRequestId.set('');
    this.saasSearchText.set('');
    this.saasErrorsOnly.set(false);
    void this.runSaasQuery();
  }

  toggleSaasErrorsOnly(): void {
    this.saasErrorsOnly.update((curr) => !curr);
  }

  buildSaasFilter(): SaaSLogQueryFilter {
    const mins = this.rangeMinutes(this.saasTimeRange());
    const startTime = new Date(Date.now() - mins * 60_000).toISOString();

    return {
      startTime,
      component: this.saasComponent() || undefined,
      logLevels: this.saasLevels().length > 0 ? this.saasLevels() : undefined,
      targetID: this.saasSelectedSourceId() || undefined,
      requestID: this.saasRequestId().trim() || undefined,
      event: this.saasEvent() || undefined,
    };
  }

  async runSaasQuery(): Promise<void> {
    this.closeDropdowns();
    this.saasCurrentPage.set(1);
    await this.logsService.querySaasLogs(this.buildSaasFilter());
  }

  async loadMoreSaasLogs(): Promise<void> {
    const token = this.logsService.saasNextToken();
    if (!token) return;
    await this.logsService.querySaasLogs(this.buildSaasFilter(), {
      append: true,
      nextToken: token,
    });
  }

  toggleSaasLiveTail(): void {
    if (this.saasLiveTail()) {
      this.stopSaasTail();
      return;
    }
    this.saasLiveTail.set(true);
    void this.runSaasQuery();
    this.saasTailTimer = setInterval(() => {
      if (!this.logsService.saasLoading()) {
        const recentStart = new Date(Date.now() - 2 * 60_000).toISOString();
        const filter: SaaSLogQueryFilter = {
          ...this.buildSaasFilter(),
          startTime: recentStart,
        };
        void this.logsService.querySaasLogs(filter, { prependLatest: true });
      }
    }, 5000);
  }

  private stopSaasTail(): void {
    this.saasLiveTail.set(false);
    if (this.saasTailTimer !== null) {
      clearInterval(this.saasTailTimer);
      this.saasTailTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Automation & Identity History Actions
  // -------------------------------------------------------------------------

  selectAutomationWorkflow(wfId: string): void {
    this.autoSelectedWorkflowId.set(wfId);
    this.autoWorkflowSearch.set('');
    this.closeDropdowns();
    void this.logsService.loadAutomationLogs(wfId);
  }

  openWorkflowTrace(entry: AutomationLogEntry): void {
    if (!entry.executionId) return;
    this.tracingEntry.set(entry);
    void this.logsService.loadWorkflowExecutionHistory(entry.executionId);
  }

  selectIdentityForHistory(identity: IdentityPickerOption): void {
    this.closeDropdowns();
    void this.logsService.loadIdentityHistoryEvents(identity);
  }

  runIdentitySearch(): void {
    void this.logsService.searchIdentities(this.identitySearchInput());
  }

  // -------------------------------------------------------------------------
  // Unified Timeline & Cross-Tab Pivot Actions
  // -------------------------------------------------------------------------

  toggleUnifiedOrigin(origin: UnifiedLogOrigin): void {
    this.unifiedOrigins.update((curr) => {
      if (curr.includes(origin)) {
        return curr.length > 1 ? curr.filter((o) => o !== origin) : curr;
      }
      return [...curr, origin];
    });
  }

  pivotToUnified(requestId: string, timestamp: string): void {
    this.unifiedOrigins.set([
      'audit',
      'saas',
      'cloud',
      'automation',
      'identity',
      'va-health',
    ]);
    this.unifiedClusterFilter.set('ALL');
    this.unifiedVaFilter.set('ALL');
    this.unifiedLevelFilter.set('ALL');
    this.unifiedSearch.set('');

    if (requestId && requestId.trim().length > 0) {
      this.unifiedRequestId.set(requestId.trim());
      this.unifiedWindowCenterMs.set(null);
    } else {
      this.unifiedRequestId.set('');
      const ms = parseTimestampToMs(timestamp);
      this.unifiedWindowCenterMs.set(ms > 0 ? ms : null);
    }

    this.switchTab('unified');
  }

  clearUnifiedFilters(): void {
    this.unifiedOrigins.set([
      'audit',
      'saas',
      'cloud',
      'automation',
      'identity',
    ]);
    this.unifiedClusterFilter.set('ALL');
    this.unifiedVaFilter.set('ALL');
    this.unifiedLevelFilter.set('ALL');
    this.unifiedRequestId.set('');
    this.unifiedSearch.set('');
    this.unifiedWindowCenterMs.set(null);
  }

  toggleUnifiedLiveTail(): void {
    if (this.unifiedLiveTail()) {
      this.stopUnifiedTail();
      return;
    }
    this.unifiedLiveTail.set(true);
    this.pollUnifiedStreams(true);
    this.unifiedTailTimer = setInterval(() => {
      this.pollUnifiedStreams(false);
    }, 10_000);
  }

  private pollUnifiedStreams(initial: boolean): void {
    if (!this.logsService.auditLoading()) {
      void this.logsService.queryAuditEvents(
        {
          timeRangeMinutes: initial ? this.rangeMinutes(this.auditTimeRange()) : 15,
          lens: this.auditLens(),
          typeFilter: this.auditTypeFilter(),
          trackingNumber: this.auditTrackingNumber(),
        },
        { prependLatest: !initial }
      );
    }
    if (!this.logsService.saasLoading()) {
      const baseFilter = this.buildSaasFilter();
      const filter: SaaSLogQueryFilter = initial
        ? baseFilter
        : { ...baseFilter, startTime: new Date(Date.now() - 5 * 60_000).toISOString() };
      void this.logsService.querySaasLogs(filter, { prependLatest: !initial });
    }
    if (!this.logsService.cloudLoading()) {
      void this.logsService.loadCloudTelemetry();
    }
    if (!this.logsService.automationLoading()) {
      void this.logsService.loadAutomationLogs(this.autoSelectedWorkflowId());
    }
    const selectedId = this.logsService.selectedIdentity();
    if (selectedId && !this.logsService.identityEventsLoading()) {
      void this.logsService.loadIdentityHistoryEvents(selectedId);
    }
  }

  private stopUnifiedTail(): void {
    this.unifiedLiveTail.set(false);
    if (this.unifiedTailTimer !== null) {
      clearInterval(this.unifiedTailTimer);
      this.unifiedTailTimer = null;
    }
  }

  toggleCloudErrorsOnly(): void {
    this.cloudSeverityFilter.update((curr) => (curr === 'ERROR' ? 'ALL' : 'ERROR'));
  }

  toggleAutoErrorsOnly(): void {
    this.autoSeverityFilter.update((curr) => (curr === 'ERROR' ? 'ALL' : 'ERROR'));
  }

  toggleVaHealthErrorsOnly(): void {
    this.vaHealthSeverityFilter.update((curr) => (curr === 'ERROR' ? 'ALL' : 'ERROR'));
  }

  toggleUnifiedErrorsOnly(): void {
    this.unifiedLevelFilter.update((curr) => (curr === 'ERROR' ? 'ALL' : 'ERROR'));
  }

  inspectUnifiedEntry(entry: UnifiedLogEntry): void {
    this.inspectEntry(
      `${entry.origin.toUpperCase()} (${entry.clusterName} · ${entry.vaHost})`,
      entry.raw,
      entry.stackTrace
    );
  }

  // -------------------------------------------------------------------------
  // Shared Inspectors & Exports
  // -------------------------------------------------------------------------

  inspectEntry(title: string, raw: Record<string, unknown>, stackTrace = ''): void {
    this.inspectedJsonTitle.set(title);
    this.inspectedJsonBody.set(JSON.stringify(raw, null, 2));
    this.inspectedStackTrace.set(stackTrace);
  }

  canExportCurrent(): boolean {
    const tab = this.activeTab();
    if (tab === 'audit') return this.filteredAuditEvents().length > 0;
    if (tab === 'saas') return this.filteredSaasLogs().length > 0;
    if (tab === 'cloud') return this.filteredCloudEntries().length > 0;
    if (tab === 'automation') return this.filteredAutomationEntries().length > 0;
    if (tab === 'identity') return this.filteredIdentityEvents().length > 0;
    if (tab === 'va-health') return this.filteredVaHealthEntries().length > 0;
    return this.filteredUnifiedEntries().length > 0;
  }

  exportCurrentCsv(): void {
    const tab = this.activeTab();
    if (tab === 'audit') {
      const rows = this.filteredAuditEvents();
      if (rows.length === 0) return;
      this.notifyExport('Search Events CSV Exported', rows.length, this.logsService.exportAuditCsv(rows));
    } else if (tab === 'saas') {
      const rows = this.filteredSaasLogs();
      if (rows.length === 0) return;
      this.notifyExport('SaaS Logs CSV Exported', rows.length, this.logsService.exportSaasCsv(rows));
    } else if (tab === 'cloud') {
      const rows = this.filteredCloudEntries();
      if (rows.length === 0) return;
      this.notifyExport('Cloud Tasks CSV Exported', rows.length, this.logsService.exportCloudCsv(rows));
    } else if (tab === 'automation') {
      const rows = this.filteredAutomationEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'Workflow & Trigger CSV Exported',
        rows.length,
        this.logsService.exportAutomationCsv(rows)
      );
    } else if (tab === 'identity') {
      const rows = this.filteredIdentityEvents();
      if (rows.length === 0) return;
      this.notifyExport(
        'Identity History CSV Exported',
        rows.length,
        this.logsService.exportIdentityHistoryCsv(rows)
      );
    } else if (tab === 'va-health') {
      const rows = this.filteredVaHealthEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'VA Health CSV Exported',
        rows.length,
        this.logsService.exportVaHealthCsv(rows)
      );
    } else {
      const rows = this.filteredUnifiedEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'All Logs CSV Exported',
        rows.length,
        this.logsService.exportUnifiedCsv(rows)
      );
    }
  }

  exportCurrentJson(): void {
    const tab = this.activeTab();
    if (tab === 'audit') {
      const rows = this.filteredAuditEvents();
      if (rows.length === 0) return;
      this.notifyExport('Search Events JSON Exported', rows.length, this.logsService.exportJson('SearchEvents', rows));
    } else if (tab === 'saas') {
      const rows = this.filteredSaasLogs();
      if (rows.length === 0) return;
      this.notifyExport('SaaS Logs JSON Exported', rows.length, this.logsService.exportJson('SaaSLogs', rows));
    } else if (tab === 'cloud') {
      const rows = this.filteredCloudEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'Cloud Tasks JSON Exported',
        rows.length,
        this.logsService.exportJson('CloudTasksAndRequests', rows)
      );
    } else if (tab === 'automation') {
      const rows = this.filteredAutomationEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'Workflow & Trigger JSON Exported',
        rows.length,
        this.logsService.exportJson('WorkflowAndTriggerLogs', rows)
      );
    } else if (tab === 'identity') {
      const rows = this.filteredIdentityEvents();
      if (rows.length === 0) return;
      this.notifyExport(
        'Identity History JSON Exported',
        rows.length,
        this.logsService.exportJson('IdentityEventHistory', rows)
      );
    } else if (tab === 'va-health') {
      const rows = this.filteredVaHealthEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'VA Health JSON Exported',
        rows.length,
        this.logsService.exportJson('VaHealthLogs', rows)
      );
    } else {
      const rows = this.filteredUnifiedEntries();
      if (rows.length === 0) return;
      this.notifyExport(
        'All Logs JSON Exported',
        rows.length,
        this.logsService.exportJson('AllLogs', rows)
      );
    }
  }

  private notifyExport(summary: string, count: number, filename: string): void {
    this.messageService.add({
      severity: 'success',
      summary,
      detail: `${count.toLocaleString()} entries -> ${filename}`,
    });
  }

  shortLogger(logger: string): string {
    if (!logger) return '-';
    const parts = logger.split('.');
    return parts.length > 2 ? parts.slice(-2).join('.') : logger;
  }

  formatTimestamp(ts: string): string {
    if (!ts) return '-';
    try {
      const d = new Date(ts);
      if (isNaN(d.getTime())) return ts;
      return d.toISOString().replace('T', ' ').slice(0, 23) + 'Z';
    } catch {
      return ts;
    }
  }

  formatWindowCenter(ms: number): string {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
  }
}
