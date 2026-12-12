import {
  AuditEventLens,
  AuditEventLogEntry,
  AutomationLogEntry,
  CloudActivityEntry,
  IdentityHistoryEventEntry,
  ManagedClusterInfo,
  ManagedVaClient,
  SaaSLogSourceOption,
  VaHealthLogEntry,
  WorkflowStepTraceEntry,
  WorkflowSummaryOption,
} from './tenant-logs.models';

/**
 * Parse Log4j, ISO-8601, or tenant event timestamps into epoch milliseconds.
 * Returns 0 when unparseable.
 */
export function parseTimestampToMs(ts: string): number {
  if (!ts) return 0;
  const trimmed = ts.trim();
  if (!trimmed) return 0;

  let normalized = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T').replace(',', '.');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) {
    normalized += 'Z';
  }

  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Build an ISC Search Lucene query string for `POST /search/v1` against `indices: ["events"]`.
 */
export function buildAuditEventSearchQuery(options: {
  timeRangeMinutes: number;
  lens: AuditEventLens;
  typeFilter?: string;
  trackingNumber?: string;
  queryText?: string;
  nowMs?: number;
}): string {
  const parts: string[] = [];
  const now = options.nowMs ?? Date.now();
  const startIso = new Date(now - options.timeRangeMinutes * 60_000).toISOString();
  parts.push(`created:[${startIso} TO now]`);

  if (options.lens === 'failed') {
    parts.push('(status:FAILED OR status:WARNING)');
  } else if (options.lens === 'admin-config') {
    parts.push(
      '(type:SOURCE OR type:RULE OR type:WORKFLOW OR type:ORG_CONFIG OR type:ROLE OR type:ACCESS_PROFILE OR type:GOVERNANCE)'
    );
  } else if (options.lens === 'auth') {
    parts.push(
      '(type:AUTHENTICATION OR type:USER_MANAGEMENT OR type:PASSWORD OR type:PAT OR type:OAUTH)'
    );
  } else if (options.lens === 'lifecycle') {
    parts.push('(type:LIFECYCLE OR type:IDENTITY_MANAGEMENT OR type:ATTRIBUTE_SYNC)');
  }

  const tf = options.typeFilter?.trim();
  if (tf) {
    parts.push(`type:${tf}`);
  }

  const tn = options.trackingNumber?.trim();
  if (tn) {
    parts.push(`trackingNumber:"${tn.replace(/"/g, '')}"`);
  }

  const qt = options.queryText?.trim();
  if (qt) {
    parts.push(`(${qt})`);
  }

  return parts.join(' AND ');
}

/**
 * Map a raw ISC Search Event object into `AuditEventLogEntry`.
 */
export function mapAuditEventEntry(raw: Record<string, any>): AuditEventLogEntry {
  const timestamp = String(raw['created'] || raw['synced'] || '');
  const status = String(raw['status'] || 'INFO').toUpperCase();
  let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
  if (status.includes('FAIL') || status.includes('ERROR')) {
    level = 'ERROR';
  } else if (status.includes('WARN') || status.includes('PARTIAL')) {
    level = 'WARN';
  }

  const attrs = (raw['attributes'] as Record<string, any>) || {};
  const actor = (raw['actor'] as Record<string, any>) || {};
  const target = (raw['target'] as Record<string, any>) || {};

  const actorName = String(actor['name'] || actor['id'] || '');
  const targetName = String(target['name'] || attrs['displayName'] || attrs['name'] || target['id'] || '');
  const name = String(raw['name'] || raw['technicalName'] || raw['operation'] || 'Event');
  const technicalName = String(raw['technicalName'] || '');
  const type = String(raw['type'] || '');
  const action = String(raw['action'] || '');
  const operation = String(raw['operation'] || '');
  const stack = String(raw['stack'] || '');
  const trackingNumber = String(raw['trackingNumber'] || attrs['trackingNumber'] || '');
  const sourceId = String(attrs['sourceId'] || attrs['source'] || '');

  const summaryBits = [name];
  if (actorName) summaryBits.push(`by ${actorName}`);
  if (targetName) summaryBits.push(`on ${targetName}`);
  if (attrs['error'] || attrs['errors']) {
    summaryBits.push(`- ${String(attrs['error'] || attrs['errors'])}`);
  }

  return {
    id: String(raw['id'] || `${timestamp}-${technicalName}-${targetName}`),
    timestamp,
    timestampMs: parseTimestampToMs(timestamp),
    level,
    status,
    type,
    action,
    operation,
    technicalName,
    name,
    actorName,
    targetName,
    stack,
    trackingNumber,
    sourceId,
    summary: summaryBits.join(' '),
    raw,
  };
}

/**
 * Map a record from `GET /access-request-status/v1` into `CloudActivityEntry` (`kind: 'access-request'`).
 */
export function mapAccessRequestStatusEntry(
  raw: Record<string, any>,
  sourceMap: Map<string, SaaSLogSourceOption>
): CloudActivityEntry {
  const id = String(raw['accessRequestId'] || raw['id'] || '');
  const state = String(raw['state'] || raw['status'] || 'UNKNOWN').toUpperCase();

  let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
  if (state.includes('REJECT') || state.includes('CANCEL') || state.includes('FAIL') || state.includes('ERROR')) {
    level = 'ERROR';
  } else if (state.includes('PENDING') || state.includes('WAITING') || state.includes('VIOLATION')) {
    level = 'WARN';
  }

  const requestedFor = (raw['requestedFor'] as Record<string, any>) || {};
  const requestedBy = (raw['requestedBy'] as Record<string, any>) || {};
  const identityName = String(requestedFor['name'] || requestedBy['name'] || '');
  const itemName = String(raw['name'] || raw['accessType'] || 'Access Request');
  const sourceId = String(raw['sourceId'] || '');
  const src = sourceMap.get(sourceId);
  const sourceName = String(raw['sourceName'] || src?.name || (sourceId || itemName));
  const timestamp = String(raw['modified'] || raw['created'] || '');

  const messages: string[] = [];
  if (raw['requesterComment']?.['comment']) {
    messages.push(`Requester: ${String(raw['requesterComment']['comment'])}`);
  }
  if (Array.isArray(raw['approvalDetails'])) {
    for (const ap of raw['approvalDetails']) {
      const comment = ap?.['approvalComment']?.['comment'] || ap?.['comment'];
      const scheme = ap?.['scheme'] || ap?.['approverType'] || 'Approver';
      const apStatus = ap?.['status'] || '';
      if (comment || apStatus) {
        messages.push(`${scheme} (${apStatus}): ${comment || ''}`.trim());
      }
    }
  }
  if (raw['sodViolationContext']) {
    messages.push(`SOD Violation: ${JSON.stringify(raw['sodViolationContext'])}`);
  }
  if (raw['errorMessages'] && Array.isArray(raw['errorMessages'])) {
    for (const em of raw['errorMessages']) {
      messages.push(typeof em === 'string' ? em : JSON.stringify(em));
    }
  }

  const summary =
    messages[0] ||
    `${itemName} (${raw['accessType'] || 'ITEM'}) -> ${state}${
      requestedBy['name'] ? ` by ${requestedBy['name']}` : ''
    }`;

  return {
    id: `req-${id || timestamp}`,
    kind: 'access-request',
    timestamp,
    timestampMs: parseTimestampToMs(timestamp),
    level,
    status: state,
    type: `Access Request (${String(raw['accessType'] || 'ACCESS')})`,
    sourceId,
    sourceName,
    clusterId: src?.clusterId || '',
    clusterName: src?.clusterName || 'Access Governance',
    requestId: id,
    identityName,
    summary,
    messages,
    raw,
  };
}

/**
 * Map a Workflow execution object from `GET /workflows/v1/{id}/executions`.
 */
export function mapWorkflowExecutionEntry(
  exec: Record<string, any>,
  wf: WorkflowSummaryOption
): AutomationLogEntry {
  const executionId = String(exec['id'] || '');
  const status = String(exec['status'] || 'Unknown');
  const upper = status.toUpperCase();

  let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
  if (upper.includes('FAIL') || upper.includes('ERROR') || upper.includes('TIMEOUT')) {
    level = 'ERROR';
  } else if (upper.includes('CANCEL') || upper.includes('WARN')) {
    level = 'WARN';
  }

  const startTime = String(exec['startTime'] || exec['created'] || '');
  const closeTime = String(exec['closeTime'] || '');
  const startMs = parseTimestampToMs(startTime);
  const closeMs = parseTimestampToMs(closeTime);
  const durationMs = startMs > 0 && closeMs >= startMs ? closeMs - startMs : 0;

  return {
    id: `wf-exec-${executionId}`,
    kind: 'workflow',
    timestamp: closeTime || startTime,
    timestampMs: parseTimestampToMs(closeTime || startTime),
    level,
    status,
    name: wf.name,
    workflowId: wf.id,
    executionId,
    triggerType: wf.triggerType || 'WORKFLOW',
    durationMs,
    requestId: String(exec['requestId'] || executionId),
    summary: exec['error']
      ? `${status}: ${String(exec['error'])}`
      : `${status}${durationMs > 0 ? ` (${durationMs} ms)` : ''}`,
    raw: exec,
  };
}

/**
 * Map workflow execution history array from `GET /workflow-executions/v1/{execId}/history`.
 */
export function mapWorkflowHistorySteps(rawSteps: any[]): WorkflowStepTraceEntry[] {
  if (!Array.isArray(rawSteps)) return [];

  return rawSteps.map((step, index) => {
    const attrs = (step?.['attributes'] as Record<string, any>) || {};
    const stepType = String(step?.['type'] || '');
    const stepName = String(attrs['stepName'] || attrs['task'] || stepType || `Step ${index + 1}`);
    const displayName = String(attrs['displayName'] || stepName);
    const errorMsg = String(attrs['error'] || attrs['failureDetails'] || '');
    const httpCode = attrs['result']?.['statusCode'] ?? attrs['statusCode'];

    let status: 'ERROR' | 'INFO' | 'SUCCESS' = 'INFO';
    if (errorMsg || stepType.toLowerCase().includes('fail')) {
      status = 'ERROR';
    } else if (stepType.toLowerCase().includes('completed') || (httpCode && Number(httpCode) >= 200 && Number(httpCode) < 300)) {
      status = 'SUCCESS';
    }

    const summary =
      errorMsg ||
      (httpCode !== undefined ? `HTTP ${httpCode}` : '') ||
      (attrs['result'] ? JSON.stringify(attrs['result']).slice(0, 140) : stepType);

    return {
      index: index + 1,
      type: stepType,
      timestamp: String(step?.['timestamp'] || ''),
      stepName,
      displayName,
      status,
      summary,
      raw: step && typeof step === 'object' ? step : { value: step },
    };
  });
}

/**
 * Map an Event Trigger invocation entry from `GET /trigger-invocations/v1/status`.
 */
export function mapTriggerInvocationEntry(raw: Record<string, any>): AutomationLogEntry {
  const id = String(raw['id'] || '');
  const completeStatus = (raw['completeInvocationStatus'] as Record<string, any>) || {};
  const startStatus = (raw['startInvocationStatus'] as Record<string, any>) || {};
  const errorStr = String(completeStatus['error'] || startStatus['error'] || raw['error'] || '');
  const localizedError = String(
    completeStatus['localizedError']?.['message'] || startStatus['localizedError']?.['message'] || ''
  );

  const completedAt = String(raw['completed'] || '');
  const createdAt = String(raw['created'] || '');
  const status = errorStr || localizedError
    ? 'FAILED'
    : completedAt
    ? 'COMPLETED'
    : 'PENDING';

  let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
  if (status === 'FAILED') level = 'ERROR';
  else if (status === 'PENDING') level = 'WARN';

  const startMs = parseTimestampToMs(createdAt);
  const endMs = parseTimestampToMs(completedAt);
  const durationMs = startMs > 0 && endMs >= startMs ? endMs - startMs : 0;

  const subName = String(raw['subscriptionName'] || raw['triggerId'] || 'Event Trigger');
  const triggerType = String(raw['type'] || 'TRIGGER');

  return {
    id: `trig-${id || createdAt}`,
    kind: 'trigger',
    timestamp: completedAt || createdAt,
    timestampMs: parseTimestampToMs(completedAt || createdAt),
    level,
    status,
    name: subName,
    workflowId: '',
    executionId: '',
    triggerType,
    durationMs,
    requestId: id,
    summary: localizedError || errorStr || `${triggerType} -> ${status}`,
    raw,
  };
}

/**
 * Map a single entry from `GET /beta/historical-identities/{id}/events`.
 */
export function mapIdentityHistoryEvent(
  raw: Record<string, any>,
  identityId: string,
  identityName: string,
  idx: number
): IdentityHistoryEventEntry {
  const timestamp = String(raw['dateTime'] || raw['timestamp'] || raw['created'] || '');
  const eventType = String(raw['eventType'] || 'Event');
  const accessItem = (raw['accessItem'] as Record<string, any>) || null;
  const accessItemType = String(raw['accessItemType'] || accessItem?.['accessType'] || '');
  const displayName = String(accessItem?.['displayName'] || raw['attributeName'] || '');
  const sourceName = String(accessItem?.['sourceName'] || raw['sourceName'] || '-');
  const attribute = String(accessItem?.['attribute'] || raw['attributeName'] || '');
  const value = String(accessItem?.['value'] || raw['newValue'] || raw['value'] || '');

  let level: 'ERROR' | 'WARN' | 'INFO' = 'INFO';
  const upperType = eventType.toUpperCase();
  if (upperType.includes('FAIL') || upperType.includes('ERROR')) {
    level = 'ERROR';
  } else if (upperType.includes('REMOVE') || upperType.includes('REVOK')) {
    level = 'WARN';
  }

  let summary = eventType;
  if (displayName) {
    summary = `${displayName}${sourceName !== '-' ? ` (${sourceName})` : ''}`;
  } else if (attribute) {
    summary = `${attribute}: ${value || String(raw['previousValue'] || '')}`;
  }

  return {
    id: `id-ev-${identityId}-${timestamp}-${idx}`,
    identityId,
    identityName,
    timestamp,
    timestampMs: parseTimestampToMs(timestamp),
    level,
    eventType,
    accessItemType,
    displayName,
    sourceName,
    attribute,
    value,
    summary,
    raw,
  };
}

/**
 * Synthesize VA health/process diagnostics entries and snapshot-diff transition entries
 * from live `/managed-clients/v1/{id}/status?type=VA` responses.
 */
export function buildVaHealthLogEntries(
  clusters: ManagedClusterInfo[],
  vaClientsMap: Map<string, ManagedVaClient[]>,
  prevSnapshot: Map<string, ManagedVaClient>,
  nowIso = new Date().toISOString()
): { entries: VaHealthLogEntry[]; nextSnapshot: Map<string, ManagedVaClient> } {
  const entries: VaHealthLogEntry[] = [];
  const nextSnapshot = new Map<string, ManagedVaClient>();
  const nowMs = parseTimestampToMs(nowIso);

  const clusterNameById = new Map<string, string>();
  for (const cl of clusters) {
    clusterNameById.set(cl.id, cl.name);
  }

  for (const [clusterId, clients] of vaClientsMap.entries()) {
    const clusterName = clusterNameById.get(clusterId) || clusterId;

    for (const va of clients) {
      nextSnapshot.set(va.id, va);
      const vaIp = va.ipAddress || va.id;
      const ts = va.lastSeen || nowIso;
      const tsMs = parseTimestampToMs(ts) || nowMs;

      const statusUpper = (va.status || 'UNKNOWN').toUpperCase();
      const statusLevel: 'ERROR' | 'WARN' | 'INFO' =
        statusUpper === 'ERROR' || statusUpper === 'OFFLINE' || statusUpper === 'UNKNOWN'
          ? 'ERROR'
          : statusUpper === 'WARNING' || statusUpper !== 'NORMAL'
          ? 'WARN'
          : 'INFO';

      // Change detection against prior refresh snapshot
      const prev = prevSnapshot.get(va.id);
      if (prev) {
        if (prev.status !== va.status) {
          entries.push({
            id: `va-chg-status-${va.id}-${tsMs}`,
            timestamp: nowIso,
            timestampMs: nowMs,
            level: statusLevel === 'INFO' ? 'INFO' : 'WARN',
            category: 'change',
            clusterId,
            clusterName,
            vaId: va.id,
            vaIp,
            component: 'va-status-transition',
            status: `${prev.status} -> ${va.status}`,
            summary: `VA ${vaIp} status changed from ${prev.status} to ${va.status}`,
            raw: { previous: prev, current: va },
          });
        }
        if (prev.ccgVersion && va.ccgVersion && prev.ccgVersion !== va.ccgVersion) {
          entries.push({
            id: `va-chg-ccg-${va.id}-${tsMs}`,
            timestamp: nowIso,
            timestampMs: nowMs,
            level: 'WARN',
            category: 'change',
            clusterId,
            clusterName,
            vaId: va.id,
            vaIp,
            component: 'ccg-version-change',
            status: `${prev.ccgVersion} -> ${va.ccgVersion}`,
            summary: `VA ${vaIp} CCG build updated from ${prev.ccgVersion} to ${va.ccgVersion}`,
            raw: { previousVersion: prev.ccgVersion, currentVersion: va.ccgVersion },
          });
        }
      }

      // Main VA status row
      entries.push({
        id: `va-status-${va.id}`,
        timestamp: ts,
        timestampMs: tsMs,
        level: statusLevel,
        category: 'status',
        clusterId,
        clusterName,
        vaId: va.id,
        vaIp,
        component: 'virtual-appliance',
        status: va.status,
        summary: `VA ${vaIp}: ${va.status} · CCG ${va.ccgVersion || '-'} · OS ${va.osVersion || '-'} · sinceSeen ${va.sinceSeenMillis}ms`,
        raw: va as unknown as Record<string, unknown>,
      });

      // Deployed process rows (ccg, charon, va_agent, otel_agent, redis, vector)
      for (const proc of va.processes) {
        const pUpper = proc.status.toUpperCase();
        const pLevel: 'ERROR' | 'WARN' | 'INFO' =
          pUpper === 'OK' || pUpper === 'NORMAL'
            ? 'INFO'
            : pUpper.includes('WARN')
            ? 'WARN'
            : 'ERROR';

        entries.push({
          id: `va-proc-${va.id}-${proc.name}`,
          timestamp: ts,
          timestampMs: tsMs,
          level: pLevel,
          category: 'process',
          clusterId,
          clusterName,
          vaId: va.id,
          vaIp,
          component: proc.name,
          status: proc.status,
          summary: `Process ${proc.name} (${proc.version || '-'}) is ${proc.status}`,
          raw: proc as unknown as Record<string, unknown>,
        });
      }

      // Health indicator errors & warnings
      for (let i = 0; i < va.healthErrors.length; i++) {
        const msg = va.healthErrors[i];
        entries.push({
          id: `va-err-${va.id}-${i}`,
          timestamp: ts,
          timestampMs: tsMs,
          level: 'ERROR',
          category: 'indicator',
          clusterId,
          clusterName,
          vaId: va.id,
          vaIp,
          component: 'health_indicator',
          status: 'ERROR',
          summary: msg,
          raw: { indicator: msg, vaId: va.id, vaIp },
        });
      }
      for (let i = 0; i < va.healthWarnings.length; i++) {
        const msg = va.healthWarnings[i];
        entries.push({
          id: `va-warn-${va.id}-${i}`,
          timestamp: ts,
          timestampMs: tsMs,
          level: 'WARN',
          category: 'indicator',
          clusterId,
          clusterName,
          vaId: va.id,
          vaIp,
          component: 'health_indicator',
          status: 'WARN',
          summary: msg,
          raw: { indicator: msg, vaId: va.id, vaIp },
        });
      }
    }
  }

  const levelRank: Record<string, number> = { ERROR: 0, WARN: 1, INFO: 2 };
  entries.sort((a, b) => {
    const rDiff = (levelRank[a.level] ?? 9) - (levelRank[b.level] ?? 9);
    if (rDiff !== 0) return rDiff;
    return b.timestampMs - a.timestampMs;
  });

  return { entries, nextSnapshot };
}
