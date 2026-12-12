import { computed, inject, Injectable, signal } from '@angular/core';
import { PluginApiError, SailpointPluginService } from '@core';
import {
  buildAuditEventSearchQuery,
  buildVaHealthLogEntries,
  mapAccessRequestStatusEntry,
  mapAuditEventEntry,
  mapIdentityHistoryEvent,
  mapTriggerInvocationEntry,
  mapWorkflowExecutionEntry,
  mapWorkflowHistorySteps,
  parseTimestampToMs,
} from './tenant-logs-mappers.util';
import {
  AuditEventLens,
  AuditEventLogEntry,
  AutomationLogEntry,
  CloudActivityEntry,
  ClusterLogConfig,
  IdentityHistoryEventEntry,
  IdentityPickerOption,
  ManagedClusterInfo,
  ManagedVaClient,
  SaaSLogEntry,
  SaaSLogQueryFilter,
  SaaSLogSourceOption,
  UnifiedLogEntry,
  VaHealthLogEntry,
  VaProcessInfo,
  WorkflowStepTraceEntry,
  WorkflowSummaryOption,
} from './tenant-logs.models';

interface RawPlatformLogsResponse {
  nextToken?: string;
  logs?: Array<Record<string, unknown>>;
}

@Injectable({ providedIn: 'root' })
export class TenantLogsService {
  private readonly plugin = inject(SailpointPluginService);

  private saasAbort: AbortController | null = null;
  private auditAbort: AbortController | null = null;
  private prevVaSnapshot = new Map<string, ManagedVaClient>();

  // Shared Metadata (Strictly Read-Only)
  readonly loadingMeta = signal<boolean>(false);
  readonly metaError = signal<string>('');
  readonly saasSources = signal<SaaSLogSourceOption[]>([]);
  readonly clusters = signal<ManagedClusterInfo[]>([]);
  readonly vaClientsMap = signal<Map<string, ManagedVaClient[]>>(new Map());

  // 1. Audit Events State (`POST /search/v1` events index - read-only search)
  readonly auditEvents = signal<AuditEventLogEntry[]>([]);
  readonly auditLoading = signal<boolean>(false);
  readonly auditError = signal<string>('');
  readonly auditLastFetchedAt = signal<string>('');

  // 2. SaaS Logs State (`POST /platform-logs/v1/query` - read-only query)
  readonly saasLogs = signal<SaaSLogEntry[]>([]);
  readonly saasLoading = signal<boolean>(false);
  readonly saasError = signal<string>('');
  readonly saasNextToken = signal<string>('');
  readonly saasLastFetchedAt = signal<string>('');

  // 3. Live Cloud Tasks, Account Activities & Access Requests (Strictly Read-Only GETs)
  readonly cloudEntries = signal<CloudActivityEntry[]>([]);
  readonly cloudLoading = signal<boolean>(false);
  readonly cloudError = signal<string>('');
  readonly cloudLastFetchedAt = signal<string>('');

  // 5. Automation Logs: Workflows & Event Trigger Invocations (Strictly Read-Only GETs)
  readonly workflows = signal<WorkflowSummaryOption[]>([]);
  readonly automationEntries = signal<AutomationLogEntry[]>([]);
  readonly automationLoading = signal<boolean>(false);
  readonly automationError = signal<string>('');
  readonly automationLastFetchedAt = signal<string>('');
  readonly workflowTraceSteps = signal<WorkflowStepTraceEntry[]>([]);
  readonly workflowTraceLoading = signal<boolean>(false);
  readonly workflowTraceError = signal<string>('');

  // 6. Per-Identity Historical Events (Strictly Read-Only)
  readonly identityOptions = signal<IdentityPickerOption[]>([]);
  readonly identitySearchLoading = signal<boolean>(false);
  readonly selectedIdentity = signal<IdentityPickerOption | null>(null);
  readonly identityEvents = signal<IdentityHistoryEventEntry[]>([]);
  readonly identityEventsLoading = signal<boolean>(false);
  readonly identityEventsError = signal<string>('');
  readonly identityEventsLastFetchedAt = signal<string>('');

  // 7. VA Process & Health Diagnostics Logs (synthesized from live VA statuses)
  readonly vaHealthEntries = signal<VaHealthLogEntry[]>([]);
  readonly vaHealthLastFetchedAt = signal<string>('');

  readonly totalErrorCount = computed<number>(() => {
    let count = 0;
    for (const r of this.auditEvents()) {
      if (r.level === 'ERROR') count++;
    }
    for (const r of this.saasLogs()) {
      if (r.level === 'ERROR' || r.level === 'FATAL') count++;
    }
    for (const r of this.cloudEntries()) {
      if (r.level === 'ERROR') count++;
    }
    for (const r of this.automationEntries()) {
      if (r.level === 'ERROR') count++;
    }
    for (const r of this.identityEvents()) {
      if (r.level === 'ERROR') count++;
    }
    for (const r of this.vaHealthEntries()) {
      if (r.level === 'ERROR') count++;
    }
    return count;
  });

  async loadSourcesAndClusters(force = false): Promise<void> {
    if (!force && (this.saasSources().length > 0 || this.clusters().length > 0)) {
      return;
    }

    this.loadingMeta.set(true);
    this.metaError.set('');

    try {
      const [sourcesList, clustersList] = await Promise.all([
        this.fetchAllSources(),
        this.plugin.get<any[]>('/managed-clusters/v1?limit=250'),
      ]);

      const rawClusters = Array.isArray(clustersList) ? clustersList : [];
      const clusterNameById = new Map<string, string>();
      const parsedClusters: ManagedClusterInfo[] = rawClusters
        .filter((c) => c?.id)
        .map((c) => {
          const id = String(c.id);
          const name = String(c.name || id);
          clusterNameById.set(id, name);
          return {
            id,
            name,
            description: String(c.description || ''),
            operational: Boolean(c.operational),
            status: String(c.status || (c.operational ? 'NORMAL' : 'UNKNOWN')),
            ccgVersion: String(c.ccgVersion || ''),
            clientType: String(c.clientType || 'CCG'),
            clientIds: Array.isArray(c.clientIds) ? c.clientIds.map(String) : [],
            logConfiguration: (c.logConfiguration as ClusterLogConfig) ?? null,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      this.clusters.set(parsedClusters);

      const sourceOpts: SaaSLogSourceOption[] = [];
      for (const s of sourcesList) {
        if (!s?.id) continue;
        const clusterId = String(s.cluster?.id || '');
        const clusterName = String(
          s.cluster?.name || (clusterId ? clusterNameById.get(clusterId) || '' : '')
        );
        sourceOpts.push({
          id: String(s.id),
          name: String(s.name || s.id),
          type: String(s.type || s.connectorName || ''),
          clusterId,
          clusterName,
        });
      }
      this.saasSources.set(sourceOpts);

      // Load VA statuses concurrently for each client ID, unwrapping `st.body`
      const vaMap = new Map<string, ManagedVaClient[]>();
      const statusCalls: Array<Promise<void>> = [];
      for (const cl of parsedClusters) {
        vaMap.set(cl.id, []);
        for (const clientId of cl.clientIds) {
          statusCalls.push(
            this.plugin
              .get<any>(`/managed-clients/v1/${encodeURIComponent(clientId)}/status?type=VA`)
              .then((st) => {
                const list = vaMap.get(cl.id) ?? [];
                list.push(this.parseVaStatusPayload(clientId, cl.id, st));
                vaMap.set(cl.id, list);
              })
              .catch(() => {
                const list = vaMap.get(cl.id) ?? [];
                list.push(this.parseVaStatusPayload(clientId, cl.id, null));
                vaMap.set(cl.id, list);
              })
          );
        }
      }

      await Promise.all(statusCalls);
      this.vaClientsMap.set(vaMap);

      // Synthesize VA Health & Process diagnostics + keep transition change logs
      const priorChanges = this.vaHealthEntries().filter((e) => e.category === 'change');
      const { entries, nextSnapshot } = buildVaHealthLogEntries(
        parsedClusters,
        vaMap,
        this.prevVaSnapshot
      );
      this.prevVaSnapshot = nextSnapshot;
      const seenIds = new Set(entries.map((e) => e.id));
      const retainedChanges = priorChanges.filter((c) => !seenIds.has(c.id));
      this.vaHealthEntries.set([...retainedChanges, ...entries]);
      this.vaHealthLastFetchedAt.set(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      this.metaError.set(this.formatApiError(err) || 'Failed to load tenant sources and clusters.');
    } finally {
      this.loadingMeta.set(false);
    }
  }

  private parseVaStatusPayload(clientId: string, clusterId: string, st: any): ManagedVaClient {
    const body = st?.body && typeof st.body === 'object' ? st.body : st ?? {};
    const processes: VaProcessInfo[] = Array.isArray(body?.deployedProcesses)
      ? body.deployedProcesses
          .filter((p: any) => p?.name)
          .map((p: any) => ({
            name: String(p.name),
            version: String(p.deployedVersion || p.version || ''),
            status: String(p.status || 'UNKNOWN'),
          }))
      : [];

    const ccgProc = processes.find((p) => p.name.toLowerCase() === 'ccg');
    const ccgVersion =
      ccgProc?.version || String(body?.lastNotifiedCcgVersion || st?.ccgVersion || '');

    const { errors: healthErrors, warnings: healthWarnings } = this.extractHealthMessages(
      body?.health_indicators
    );

    const ipAddress = String(
      body?.internal_ip ||
        body?.ipAddress ||
        body?.privateIp ||
        body?.internalIp ||
        st?.ipAddress ||
        ''
    );

    const status = String(
      st?.status || body?.status || (st?.operational ? 'NORMAL' : 'UNKNOWN')
    );

    return {
      id: clientId,
      clusterId,
      ipAddress,
      status,
      version: ccgVersion || String(body?.va_version || st?.version || ''),
      name: String(st?.name || body?.name || ipAddress || clientId),
      hostname: String(body?.hostname || ''),
      ccgVersion,
      osVersion: String(body?.os_version || ''),
      lastSeen: String(st?.timestamp || ''),
      sinceSeenMillis: Number(body?.sinceSeenMillis || 0) || 0,
      healthStatus: String(body?.consolidatedHealthIndicatorsStatus || status),
      healthErrors,
      healthWarnings,
      processes,
    };
  }

  private extractHealthMessages(indicators: any): { errors: string[]; warnings: string[] } {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!indicators || typeof indicators !== 'object') {
      return { errors, warnings };
    }

    for (const [category, val] of Object.entries(indicators)) {
      if (!val || typeof val !== 'object') continue;
      const obj = val as Record<string, unknown>;
      if (Array.isArray(obj['errors'])) {
        for (const msg of obj['errors']) {
          errors.push(`${category}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
        }
      }
      if (Array.isArray(obj['warnings'])) {
        for (const msg of obj['warnings']) {
          warnings.push(`${category}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
        }
      }
    }
    return { errors, warnings };
  }

  // -------------------------------------------------------------------------
  // 1. Audit & Security Event Logs (`POST /search/v1` events index)
  // -------------------------------------------------------------------------

  async queryAuditEvents(
    options: {
      timeRangeMinutes: number;
      lens: AuditEventLens;
      typeFilter?: string;
      trackingNumber?: string;
      queryText?: string;
    },
    behavior: { prependLatest?: boolean; limit?: number } = {}
  ): Promise<void> {
    this.auditAbort?.abort();
    const controller = new AbortController();
    this.auditAbort = controller;

    this.auditLoading.set(true);
    this.auditError.set('');

    try {
      const query = buildAuditEventSearchQuery(options);
      const limit = behavior.limit ?? 200;
      const resp = await this.plugin.post<any[]>(
        `/search/v1?limit=${limit}`,
        {
          indices: ['events'],
          query: { query },
          sort: ['-created'],
        },
        { signal: controller.signal }
      );

      if (controller.signal.aborted) return;

      const list = Array.isArray(resp) ? resp : [];
      const mapped = list.map((item) => mapAuditEventEntry(item));

      if (behavior.prependLatest) {
        this.auditEvents.update((existing) => {
          const seen = new Set(existing.map((e) => e.id));
          const combined = [...existing];
          for (const item of mapped) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              combined.push(item);
            }
          }
          combined.sort((a, b) => b.timestampMs - a.timestampMs);
          return combined;
        });
      } else {
        mapped.sort((a, b) => b.timestampMs - a.timestampMs);
        this.auditEvents.set(mapped);
      }
      this.auditLastFetchedAt.set(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      this.auditError.set(this.formatApiError(err) || 'Failed to query tenant search events.');
    } finally {
      this.auditLoading.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // 2. SaaS Platform Logs (`POST /platform-logs/v1/query` - Read-Only Search)
  // -------------------------------------------------------------------------

  async querySaasLogs(
    filter: SaaSLogQueryFilter,
    options: { append?: boolean; nextToken?: string; prependLatest?: boolean } = {}
  ): Promise<void> {
    this.saasAbort?.abort();
    const controller = new AbortController();
    this.saasAbort = controller;

    this.saasLoading.set(true);
    this.saasError.set('');

    try {
      const cleanFilter: Record<string, unknown> = {
        startTime: filter.startTime,
      };
      if (filter.endTime) cleanFilter['endTime'] = filter.endTime;
      if (filter.component) cleanFilter['component'] = filter.component;
      if (filter.logLevels && filter.logLevels.length > 0) {
        cleanFilter['logLevels'] = filter.logLevels;
      }
      if (filter.targetID) cleanFilter['targetID'] = filter.targetID;
      if (filter.targetName) cleanFilter['targetName'] = filter.targetName;
      if (filter.requestID) cleanFilter['requestID'] = filter.requestID;
      if (filter.event) cleanFilter['event'] = filter.event;

      const resp = await this.plugin.post<RawPlatformLogsResponse>(
        '/platform-logs/v1/query',
        {
          filter: cleanFilter,
          nextToken: options.nextToken ?? '',
        },
        { experimental: true, signal: controller.signal }
      );

      if (controller.signal.aborted) return;

      const sourceNameById = new Map<string, string>();
      for (const src of this.saasSources()) {
        sourceNameById.set(src.id, src.name);
      }

      const rawList = Array.isArray(resp?.logs) ? resp.logs : [];
      const mapped = rawList.map((item, idx) => this.mapSaasLogEntry(item, idx, sourceNameById));

      if (options.append) {
        this.saasLogs.update((existing) => this.mergeUniqueSaasLogs(existing, mapped, false));
      } else if (options.prependLatest) {
        this.saasLogs.update((existing) => this.mergeUniqueSaasLogs(existing, mapped, true));
      } else {
        mapped.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        this.saasLogs.set(mapped);
      }

      if (!options.prependLatest) {
        this.saasNextToken.set(typeof resp?.nextToken === 'string' ? resp.nextToken : '');
      }
      this.saasLastFetchedAt.set(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      this.saasError.set(this.formatApiError(err) || 'Failed to query SaaS platform logs.');
    } finally {
      this.saasLoading.set(false);
    }
  }

  clearSaasLogs(): void {
    this.saasLogs.set([]);
    this.saasNextToken.set('');
    this.saasError.set('');
  }

  // -------------------------------------------------------------------------
  // 3. Live Cloud Tasks, Account Activities & Access Requests (Strictly Read-Only)
  // -------------------------------------------------------------------------

  async loadCloudTelemetry(limit = 100): Promise<void> {
    this.cloudLoading.set(true);
    this.cloudError.set('');

    try {
      await this.loadSourcesAndClusters();

      const [tasksRes, activitiesRes, requestsRes] = await Promise.allSettled([
        this.plugin.get<any[]>(`/task-status/v1?limit=${limit}&sorters=-created`),
        this.plugin.get<any[]>(`/account-activities/v1?limit=${limit}&sorters=-created`),
        this.plugin.get<any[]>(`/access-request-status/v1?limit=${limit}&sorters=-created`),
      ]);

      const sourceMap = new Map<string, SaaSLogSourceOption>();
      for (const s of this.saasSources()) {
        sourceMap.set(s.id, s);
      }

      const merged: CloudActivityEntry[] = [];
      const errors: string[] = [];

      if (tasksRes.status === 'fulfilled' && Array.isArray(tasksRes.value)) {
        for (const task of tasksRes.value) {
          merged.push(this.mapTaskStatusEntry(task, sourceMap));
        }
      } else if (tasksRes.status === 'rejected') {
        errors.push(this.formatApiError(tasksRes.reason) || 'Failed to read task statuses');
      }

      if (activitiesRes.status === 'fulfilled' && Array.isArray(activitiesRes.value)) {
        for (const act of activitiesRes.value) {
          merged.push(this.mapAccountActivityEntry(act, sourceMap));
        }
      } else if (activitiesRes.status === 'rejected') {
        errors.push(
          this.formatApiError(activitiesRes.reason) || 'Failed to read account activities'
        );
      }

      if (requestsRes.status === 'fulfilled' && Array.isArray(requestsRes.value)) {
        for (const req of requestsRes.value) {
          merged.push(mapAccessRequestStatusEntry(req, sourceMap));
        }
      } else if (requestsRes.status === 'rejected') {
        errors.push(
          this.formatApiError(requestsRes.reason) || 'Failed to read access request statuses'
        );
      }

      merged.sort((a, b) => b.timestampMs - a.timestampMs);
      this.cloudEntries.set(merged);
      if (errors.length > 0 && merged.length === 0) {
        this.cloudError.set(errors.join(' | '));
      } else if (errors.length > 0) {
        this.cloudError.set(`Partial telemetry warning: ${errors.join(' | ')}`);
      }
      this.cloudLastFetchedAt.set(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      this.cloudError.set(this.formatApiError(err) || 'Failed to load cloud task telemetry.');
    } finally {
      this.cloudLoading.set(false);
    }
  }

  private mapTaskStatusEntry(
    task: Record<string, any>,
    sourceMap: Map<string, SaaSLogSourceOption>
  ): CloudActivityEntry {
    const id = String(task['id'] || '');
    const target = (task['target'] as Record<string, any>) || {};
    const attrs = (task['attributes'] as Record<string, any>) || {};
    const sourceId = String(target['id'] || attrs['appId'] || '');
    const src = sourceMap.get(sourceId);
    const sourceName = String(target['name'] || src?.name || attrs['applications'] || sourceId || '-');
    const completionStatus = String(
      task['completionStatus'] || (task['completed'] ? 'COMPLETED' : 'RUNNING')
    );

    const rawMessages = Array.isArray(task['messages']) ? task['messages'] : [];
    const msgTexts: string[] = [];
    for (const m of rawMessages) {
      if (typeof m === 'string') {
        msgTexts.push(m);
      } else if (m && typeof m === 'object') {
        const txt = m['localizedText']?.['message'] || m['key'] || JSON.stringify(m);
        if (txt) msgTexts.push(String(txt));
      }
    }

    let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
    const upperStatus = completionStatus.toUpperCase();
    if (upperStatus.includes('ERROR') || upperStatus.includes('FAIL')) {
      level = 'ERROR';
    } else if (upperStatus.includes('WARN')) {
      level = 'WARN';
    }

    const type = String(
      task['taskDefinitionSummary']?.['uniqueName'] ||
        task['uniqueName'] ||
        task['description'] ||
        'Task'
    );
    const timestamp = String(task['completed'] || task['modified'] || task['created'] || '');
    const requestId = String(attrs['creatorRequestId'] || '');
    const summaryParts: string[] = [];
    if (attrs['total'] !== undefined) summaryParts.push(`total=${attrs['total']}`);
    if (attrs['created'] !== undefined) summaryParts.push(`created=${attrs['created']}`);
    if (attrs['updated'] !== undefined) summaryParts.push(`updated=${attrs['updated']}`);
    if (attrs['deleted'] !== undefined) summaryParts.push(`deleted=${attrs['deleted']}`);
    const summary =
      msgTexts[0] ||
      String(task['progress'] || '') ||
      (summaryParts.length > 0 ? `${completionStatus} (${summaryParts.join(', ')})` : completionStatus);

    return {
      id: `task-${id}`,
      kind: 'task',
      timestamp,
      timestampMs: parseTimestampToMs(timestamp),
      level,
      status: completionStatus,
      type,
      sourceId,
      sourceName,
      clusterId: src?.clusterId || '',
      clusterName: src?.clusterName || (sourceId ? 'Cloud / SaaS' : '-'),
      requestId,
      identityName: String(task['launcher'] || ''),
      summary,
      messages: msgTexts,
      raw: task,
    };
  }

  private mapAccountActivityEntry(
    act: Record<string, any>,
    sourceMap: Map<string, SaaSLogSourceOption>
  ): CloudActivityEntry {
    const id = String(act['id'] || '');
    const items = Array.isArray(act['items']) ? act['items'] : [];
    const errors = Array.isArray(act['errors']) ? act['errors'].map(String) : [];
    const warnings = Array.isArray(act['warnings']) ? act['warnings'].map(String) : [];
    const firstItem = (items[0] as Record<string, any>) || {};
    const sourceId = String(
      firstItem['sourceId'] || firstItem['accountRequestInfo']?.['source']?.['id'] || ''
    );
    const src = sourceMap.get(sourceId);
    const sourceName = String(
      firstItem['accountRequestInfo']?.['source']?.['name'] || src?.name || sourceId || '-'
    );
    const completionStatus = String(act['completionStatus'] || act['executionStatus'] || 'UNKNOWN');

    let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
    const upper = completionStatus.toUpperCase();
    if (upper.includes('ERROR') || upper.includes('FAIL') || errors.length > 0) {
      level = 'ERROR';
    } else if (upper.includes('WARN') || upper.includes('INCOMPLETE') || warnings.length > 0) {
      level = 'WARN';
    }

    const identityName = String(
      act['targetIdentitySummary']?.['name'] || act['requesterIdentitySummary']?.['name'] || ''
    );
    const itemDesc =
      items.length > 0
        ? `${firstItem['operation'] || ''} ${firstItem['attribute'] || ''}=${
            firstItem['value'] || ''
          }`.trim()
        : '';
    const allMsgs = [...errors, ...warnings];
    const timestamp = String(act['completed'] || act['modified'] || act['created'] || '');

    return {
      id: `act-${id}`,
      kind: 'activity',
      timestamp,
      timestampMs: parseTimestampToMs(timestamp),
      level,
      status: completionStatus,
      type: String(act['type'] || 'Account Activity'),
      sourceId,
      sourceName,
      clusterId: src?.clusterId || '',
      clusterName: src?.clusterName || (sourceId ? 'Cloud / Governance' : '-'),
      requestId: String(act['name'] || id),
      identityName,
      summary: allMsgs[0] || itemDesc || completionStatus,
      messages: allMsgs,
      raw: act,
    };
  }

  // -------------------------------------------------------------------------
  // 6. Automation Logs: Workflows & Event Trigger Invocations (Strictly Read-Only)
  // -------------------------------------------------------------------------

  async loadAutomationLogs(selectedWorkflowId = ''): Promise<void> {
    this.automationLoading.set(true);
    this.automationError.set('');

    try {
      const [wfRes, trigRes] = await Promise.allSettled([
        this.plugin.get<any[]>('/workflows/v1?limit=250'),
        this.plugin.get<any[]>('/trigger-invocations/v1/status?limit=100'),
      ]);

      const errors: string[] = [];
      let wfOptions: WorkflowSummaryOption[] = [];

      if (wfRes.status === 'fulfilled' && Array.isArray(wfRes.value)) {
        wfOptions = wfRes.value
          .filter((w) => w?.id)
          .map((w) => ({
            id: String(w.id),
            name: String(w.name || w.id),
            enabled: Boolean(w.enabled),
            triggerType: String(w.trigger?.type || ''),
            executionCount: Number(w.executionCount || 0) || 0,
            failureCount: Number(w.failureCount || 0) || 0,
            modified: String(w.modified || w.created || ''),
          }))
          .sort(
            (a, b) =>
              Number(b.enabled) - Number(a.enabled) ||
              parseTimestampToMs(b.modified) - parseTimestampToMs(a.modified) ||
              a.name.localeCompare(b.name)
          );
      } else if (wfRes.status === 'rejected') {
        errors.push(this.formatApiError(wfRes.reason) || 'Failed to read workflows');
      }

      const entries: AutomationLogEntry[] = [];

      if (trigRes.status === 'fulfilled' && Array.isArray(trigRes.value)) {
        for (const t of trigRes.value) {
          entries.push(mapTriggerInvocationEntry(t));
        }
      } else if (trigRes.status === 'rejected') {
        errors.push(
          this.formatApiError(trigRes.reason) || 'Failed to read trigger invocation statuses'
        );
      }

      // `/workflows/v1` list responses return executionCount=0 even when executions exist,
      // so query the top 20 enabled / recently modified workflows concurrently in batches of 5.
      const targets = selectedWorkflowId
        ? wfOptions.filter((w) => w.id === selectedWorkflowId)
        : wfOptions.slice(0, 20);

      const execCountsByWf = new Map<string, { total: number; failed: number }>();

      for (let i = 0; i < targets.length; i += 5) {
        const chunk = targets.slice(i, i + 5);
        const execResults = await Promise.allSettled(
          chunk.map((wf) =>
            this.plugin
              .get<any[]>(`/workflows/v1/${encodeURIComponent(wf.id)}/executions?limit=15`)
              .then((list) => ({ wf, list }))
          )
        );
        for (const res of execResults) {
          if (res.status === 'fulfilled' && Array.isArray(res.value.list)) {
            let total = 0;
            let failed = 0;
            for (const exec of res.value.list) {
              const mapped = mapWorkflowExecutionEntry(exec, res.value.wf);
              entries.push(mapped);
              total++;
              if (mapped.level === 'ERROR') failed++;
            }
            execCountsByWf.set(res.value.wf.id, { total, failed });
          }
        }
      }

      if (wfOptions.length > 0) {
        wfOptions = wfOptions
          .map((wf) => {
            const counts = execCountsByWf.get(wf.id);
            if (!counts) return wf;
            return {
              ...wf,
              executionCount: Math.max(wf.executionCount, counts.total),
              failureCount: Math.max(wf.failureCount, counts.failed),
            };
          })
          .sort(
            (a, b) =>
              b.executionCount - a.executionCount ||
              b.failureCount - a.failureCount ||
              Number(b.enabled) - Number(a.enabled) ||
              parseTimestampToMs(b.modified) - parseTimestampToMs(a.modified) ||
              a.name.localeCompare(b.name)
          );
        this.workflows.set(wfOptions);
      }

      entries.sort((a, b) => b.timestampMs - a.timestampMs);
      this.automationEntries.set(entries);

      if (errors.length > 0 && entries.length === 0) {
        this.automationError.set(errors.join(' | '));
      } else if (errors.length > 0) {
        this.automationError.set(`Partial warning: ${errors.join(' | ')}`);
      }
      this.automationLastFetchedAt.set(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      this.automationError.set(
        this.formatApiError(err) || 'Failed to load workflow and trigger logs.'
      );
    } finally {
      this.automationLoading.set(false);
    }
  }

  async loadWorkflowExecutionHistory(executionId: string): Promise<void> {
    if (!executionId) return;
    this.workflowTraceSteps.set([]);
    this.workflowTraceLoading.set(true);
    this.workflowTraceError.set('');

    try {
      const steps = await this.plugin.get<any[]>(
        `/workflow-executions/v1/${encodeURIComponent(executionId)}/history`
      );
      this.workflowTraceSteps.set(mapWorkflowHistorySteps(steps));
    } catch (err: unknown) {
      this.workflowTraceError.set(
        this.formatApiError(err) || 'Failed to load workflow execution step history.'
      );
    } finally {
      this.workflowTraceLoading.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // 7. Per-Identity Historical Event Logs (Strictly Read-Only)
  // -------------------------------------------------------------------------

  async searchIdentities(query = ''): Promise<void> {
    this.identitySearchLoading.set(true);
    try {
      const q = query.trim();
      let rawList: any[] = [];
      if (q) {
        const clean = q.replace(/"/g, '');
        const resp = await this.plugin.post<any[]>('/search/v1?limit=25', {
          indices: ['identities'],
          query: {
            query: `name:*${clean}* OR displayName:*${clean}* OR alias:*${clean}* OR email:*${clean}*`,
          },
          sort: ['name'],
        });
        rawList = Array.isArray(resp) ? resp : [];
      } else {
        const resp = await this.plugin.get<any[]>('/public-identities/v1?limit=50&sorters=name');
        rawList = Array.isArray(resp) ? resp : [];
      }

      const opts: IdentityPickerOption[] = rawList
        .filter((i) => i?.id)
        .map((i) => ({
          id: String(i.id),
          name: String(i.displayName || i.name || i.alias || i.id),
          alias: String(i.alias || ''),
          email: String(i.email || i.attributes?.email || ''),
          lifecycleState: String(
            i.lifecycleState?.stateName || i.attributes?.cloudLifecycleState || ''
          ),
        }));
      this.identityOptions.set(opts);
    } catch {
      // keep existing options on transient search failure
    } finally {
      this.identitySearchLoading.set(false);
    }
  }

  async loadIdentityHistoryEvents(identity: IdentityPickerOption): Promise<void> {
    this.selectedIdentity.set(identity);
    this.identityEventsLoading.set(true);
    this.identityEventsError.set('');

    try {
      const list = await this.plugin.get<any[]>(
        `/beta/historical-identities/${encodeURIComponent(identity.id)}/events?limit=100`
      );
      const rawArr = Array.isArray(list) ? list : [];
      const mapped = rawArr.map((ev, idx) =>
        mapIdentityHistoryEvent(ev, identity.id, identity.name, idx)
      );
      mapped.sort((a, b) => b.timestampMs - a.timestampMs);
      this.identityEvents.set(mapped);
      this.identityEventsLastFetchedAt.set(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      this.identityEvents.set([]);
      this.identityEventsError.set(
        this.formatApiError(err) || 'Failed to load identity event history.'
      );
    } finally {
      this.identityEventsLoading.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // Exports (Iframe-Safe Blob Downloads)
  // -------------------------------------------------------------------------

  exportAuditCsv(rows: AuditEventLogEntry[]): string {
    const filename = `SearchEvents_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Status',
      'Type',
      'Technical Name',
      'Operation',
      'Actor',
      'Target',
      'Tracking Number',
      'Summary',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.status,
          r.type,
          r.technicalName,
          r.operation,
          r.actorName,
          r.targetName,
          r.trackingNumber,
          r.summary,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportSaasCsv(rows: SaaSLogEntry[]): string {
    const filename = `SaaSLogs_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Level',
      'Component',
      'Event',
      'Source',
      'Command',
      'Request ID',
      'Message',
      'Target ID',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.level,
          r.component,
          r.event,
          r.sourceName,
          r.commandType,
          r.requestID,
          r.displayMessage,
          r.targetID,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportCloudCsv(rows: CloudActivityEntry[]): string {
    const filename = `CloudTasksAndRequests_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Level',
      'Kind',
      'Status',
      'Type',
      'Cluster',
      'Source',
      'Identity / Launcher',
      'Request ID',
      'Summary',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.level,
          r.kind,
          r.status,
          r.type,
          r.clusterName,
          r.sourceName,
          r.identityName,
          r.requestId,
          r.summary,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportAutomationCsv(rows: AutomationLogEntry[]): string {
    const filename = `WorkflowAndTriggerLogs_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Level',
      'Kind',
      'Status',
      'Name',
      'Trigger Type',
      'Duration (ms)',
      'Request / Execution ID',
      'Summary',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.level,
          r.kind,
          r.status,
          r.name,
          r.triggerType,
          String(r.durationMs),
          r.requestId,
          r.summary,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportIdentityHistoryCsv(rows: IdentityHistoryEventEntry[]): string {
    const filename = `IdentityEventHistory_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Identity',
      'Event Type',
      'Access Type',
      'Source',
      'Attribute',
      'Value',
      'Summary',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.identityName,
          r.eventType,
          r.accessItemType,
          r.sourceName,
          r.attribute,
          r.value,
          r.summary,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportVaHealthCsv(rows: VaHealthLogEntry[]): string {
    const filename = `VaHealthLogs_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Level',
      'Category',
      'Cluster',
      'VA IP',
      'Component',
      'Status',
      'Summary',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.level,
          r.category,
          r.clusterName,
          r.vaIp,
          r.component,
          r.status,
          r.summary,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportUnifiedCsv(rows: UnifiedLogEntry[]): string {
    const filename = `AllLogs_${this.formatFileTimestamp(new Date())}.csv`;
    const headers = [
      'Timestamp',
      'Origin',
      'Level',
      'Cluster',
      'VA Host',
      'Source',
      'Event / Logger',
      'Request ID',
      'Message',
    ];
    const lines = [headers.map((h) => this.csvCell(h)).join(',')];
    for (const r of rows) {
      const msg = r.stackTrace ? `${r.message}\n${r.stackTrace}` : r.message;
      lines.push(
        [
          r.timestamp,
          r.origin.toUpperCase(),
          r.level,
          r.clusterName,
          r.vaHost,
          r.sourceName,
          r.eventOrLogger,
          r.requestId,
          msg,
        ]
          .map((c) => this.csvCell(String(c ?? '')))
          .join(',')
      );
    }
    this.triggerBlobDownload(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), filename);
    return filename;
  }

  exportJson(filenamePrefix: string, data: unknown): string {
    const filename = `${filenamePrefix}_${this.formatFileTimestamp(new Date())}.json`;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8;' });
    this.triggerBlobDownload(blob, filename);
    return filename;
  }

  // -------------------------------------------------------------------------
  // Private Helpers
  // -------------------------------------------------------------------------

  private async fetchAllSources(): Promise<any[]> {
    const all: any[] = [];
    let offset = 0;
    const limit = 250;
    while (true) {
      const page = await this.plugin.get<any[]>(`/sources/v1?limit=${limit}&offset=${offset}&sorters=name`);
      const items = Array.isArray(page) ? page : [];
      all.push(...items);
      if (items.length < limit) break;
      offset += items.length;
    }
    return all;
  }

  private mapSaasLogEntry(
    raw: Record<string, unknown>,
    index: number,
    sourceNameById: Map<string, string>
  ): SaaSLogEntry {
    const timestamp = String(raw['timestamp'] || '');
    const level = String(raw['level'] || 'INFO').toUpperCase();
    const event = String(raw['event'] || '');
    const component = String(raw['component'] || '');
    const targetID = String(raw['targetID'] || '');
    const targetName = String(raw['targetName'] || '');
    const sourceId = String(raw['sourceId'] || '');
    const requestID = String(raw['requestID'] || '');
    const eventStatus = String(raw['eventStatus'] || '');
    const eventSummary = String(raw['eventSummary'] || '');
    const identityObj = (raw['identity'] as Record<string, unknown>) || {};
    const identityName = String(identityObj['name'] || identityObj['id'] || '');

    let commandType = '';
    let displayMessage = '';
    let parsedMsg = raw['message'];

    if (typeof parsedMsg === 'string') {
      const trimmed = parsedMsg.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          parsedMsg = JSON.parse(trimmed);
        } catch {
          displayMessage = trimmed;
        }
      } else {
        displayMessage = trimmed;
      }
    }

    if (parsedMsg && typeof parsedMsg === 'object') {
      const msgObj = parsedMsg as Record<string, unknown>;
      commandType = String(msgObj['commandType'] || '');
      displayMessage =
        typeof msgObj['message'] === 'string' && msgObj['message'].trim().length > 0
          ? msgObj['message']
          : JSON.stringify(msgObj);
    }

    if (!displayMessage) {
      displayMessage = eventSummary || event || JSON.stringify(raw);
    }

    const sourceName =
      targetName ||
      sourceNameById.get(sourceId) ||
      sourceNameById.get(targetID) ||
      (parsedMsg && typeof parsedMsg === 'object' ? String((parsedMsg as any)['AppType'] || '') : '') ||
      sourceId ||
      targetID ||
      '-';

    const uniqueKey = `${timestamp}|${requestID}|${event}|${targetID}|${displayMessage.slice(0, 80)}|${index}`;

    return {
      id: uniqueKey,
      tenantID: String(raw['tenantID'] || ''),
      timestamp,
      level,
      event,
      component,
      targetID,
      targetName,
      sourceId,
      requestID,
      commandType,
      sourceName,
      displayMessage,
      eventStatus,
      eventSummary,
      identityName,
      raw,
    };
  }

  private mergeUniqueSaasLogs(
    existing: SaaSLogEntry[],
    incoming: SaaSLogEntry[],
    newestFirst: boolean
  ): SaaSLogEntry[] {
    const dedupeKey = (e: SaaSLogEntry) => `${e.timestamp}|${e.requestID}|${e.event}|${e.displayMessage}`;
    const seen = new Set(existing.map(dedupeKey));
    const combined = [...existing];
    for (const item of incoming) {
      const k = dedupeKey(item);
      if (!seen.has(k)) {
        seen.add(k);
        combined.push(item);
      }
    }
    if (newestFirst) {
      combined.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    }
    return combined;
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
