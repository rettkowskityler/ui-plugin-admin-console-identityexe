import { describe, expect, it } from 'vitest';
import {
  buildAuditEventSearchQuery,
  buildVaHealthLogEntries,
  mapAccessRequestStatusEntry,
  mapAuditEventEntry,
  mapIdentityHistoryEvent,
  mapTriggerInvocationEntry,
  mapWorkflowExecutionEntry,
  mapWorkflowHistorySteps,
} from './tenant-logs-mappers.util';
import {
  ManagedClusterInfo,
  ManagedVaClient,
  SaaSLogSourceOption,
  WorkflowSummaryOption,
} from './tenant-logs.models';

describe('tenant-logs-mappers.util', () => {
  it('builds Lucene event search queries across lenses and trackingNumber', () => {
    const fixedNow = Date.parse('2026-12-10T15:00:00.000Z');

    const failedQ = buildAuditEventSearchQuery({
      timeRangeMinutes: 60,
      lens: 'failed',
      nowMs: fixedNow,
    });
    expect(failedQ).toContain('created:[2026-12-10T14:00:00.000Z TO now]');
    expect(failedQ).toContain('(status:FAILED OR status:WARNING)');

    const adminQ = buildAuditEventSearchQuery({
      timeRangeMinutes: 1440,
      lens: 'admin-config',
      typeFilter: 'SOURCE',
      trackingNumber: 'track-123',
      nowMs: fixedNow,
    });
    expect(adminQ).toContain('type:SOURCE');
    expect(adminQ).toContain('trackingNumber:"track-123"');

    const authQ = buildAuditEventSearchQuery({
      timeRangeMinutes: 60,
      lens: 'auth',
      nowMs: fixedNow,
    });
    expect(authQ).toContain('type:AUTHENTICATION');

    const lcQ = buildAuditEventSearchQuery({
      timeRangeMinutes: 60,
      lens: 'lifecycle',
      nowMs: fixedNow,
    });
    expect(lcQ).toContain('type:LIFECYCLE');
  });

  it('maps ISC search audit event payloads', () => {
    const entry = mapAuditEventEntry({
      id: 'ev-1',
      created: '2026-12-10T14:30:00.000Z',
      status: 'FAILED',
      type: 'PROVISIONING',
      operation: 'MODIFY',
      technicalName: 'MODIFY_ACCOUNT_FAILED',
      name: 'Modify Account Failed',
      actor: { name: 'alex.admin' },
      target: { name: 'Active Directory' },
      stack: 'diana',
      trackingNumber: 'req-777',
      attributes: { sourceId: 'src-1', error: 'LDAP 49' },
    });

    expect(entry.level).toBe('ERROR');
    expect(entry.actorName).toBe('alex.admin');
    expect(entry.targetName).toBe('Active Directory');
    expect(entry.trackingNumber).toBe('req-777');
    expect(entry.summary).toContain('LDAP 49');
  });

  it('maps access request statuses including approvals and SOD context', () => {
    const sourceMap = new Map<string, SaaSLogSourceOption>([
      [
        'src-erp',
        { id: 'src-erp', name: 'Enterprise ERP', type: 'Web Services', clusterId: 'c1', clusterName: 'Prod Cluster' },
      ],
    ]);

    const mapped = mapAccessRequestStatusEntry(
      {
        accessRequestId: 'ar-901',
        state: 'REJECTED',
        accessType: 'ENTITLEMENT',
        name: 'ERP_Admin',
        sourceId: 'src-erp',
        created: '2026-12-10T14:00:00Z',
        requestedFor: { name: 'Jane Rivera' },
        requestedBy: { name: 'Manager Bob' },
        approvalDetails: [
          { scheme: 'MANAGER', status: 'REJECTED', approvalComment: { comment: 'Not needed for role' } },
        ],
        sodViolationContext: { state: 'ERROR' },
      },
      sourceMap
    );

    expect(mapped.kind).toBe('access-request');
    expect(mapped.level).toBe('ERROR');
    expect(mapped.clusterName).toBe('Prod Cluster');
    expect(mapped.identityName).toBe('Jane Rivera');
    expect(mapped.messages[0]).toContain('Not needed for role');
    expect(mapped.messages[1]).toContain('SOD Violation');
  });

  it('maps workflow executions, step history traces, and trigger invocations', () => {
    const wf: WorkflowSummaryOption = {
      id: 'wf-1',
      name: 'Provisioning Alert',
      enabled: true,
      triggerType: 'EVENT',
      executionCount: 5,
      failureCount: 1,
      modified: '2026-12-10T12:00:00Z',
    };

    const exec = mapWorkflowExecutionEntry(
      {
        id: 'exec-10',
        status: 'Failed',
        startTime: '2026-12-10T14:00:00.000Z',
        closeTime: '2026-12-10T14:00:02.500Z',
        error: 'HTTP 500 timeout',
        requestId: 'req-wf-10',
      },
      wf
    );

    expect(exec.kind).toBe('workflow');
    expect(exec.level).toBe('ERROR');
    expect(exec.durationMs).toBe(2500);
    expect(exec.summary).toContain('HTTP 500 timeout');

    const steps = mapWorkflowHistorySteps([
      {
        type: 'ActivityTaskStarted',
        timestamp: '2026-12-10T14:00:00.500Z',
        attributes: { displayName: 'Call Webhook', stepName: 'HTTP Request', result: { statusCode: 200 } },
      },
      {
        type: 'WorkflowExecutionFailed',
        timestamp: '2026-12-10T14:00:02.500Z',
        attributes: { displayName: 'Notify Error', error: 'Connection refused' },
      },
    ]);
    expect(steps.length).toBe(2);
    expect(steps[0].status).toBe('SUCCESS');
    expect(steps[1].status).toBe('ERROR');
    expect(steps[1].summary).toContain('Connection refused');

    const trigFail = mapTriggerInvocationEntry({
      id: 'tr-1',
      triggerId: 'idn:identity-created',
      subscriptionName: 'Onboarding Webhook',
      type: 'FIRE_AND_FORGET',
      created: '2026-12-10T14:10:00Z',
      completeInvocationStatus: { error: '503 Service Unavailable' },
    });
    expect(trigFail.kind).toBe('trigger');
    expect(trigFail.level).toBe('ERROR');
    expect(trigFail.summary).toContain('503 Service Unavailable');
  });

  it('maps real historical identity events cleanly', () => {
    const ev = mapIdentityHistoryEvent(
      {
        eventType: 'AccessItemAssociated',
        dateTime: '2026-12-10T12:32:04.645Z',
        identityId: 'id-123',
        accessItemType: 'entitlement',
        accessItem: {
          displayName: 'Enterprise HR',
          sourceName: 'Enterprise HR',
          attribute: 'groups',
          value: '9b1d1c1b',
        },
      },
      'id-123',
      'Alex Admin',
      0
    );

    expect(ev.level).toBe('INFO');
    expect(ev.identityName).toBe('Alex Admin');
    expect(ev.attribute).toBe('groups');
    expect(ev.sourceName).toBe('Enterprise HR');
    expect(ev.summary).toContain('Enterprise HR');
  });

  it('synthesizes VA health logs and detects status/version snapshot changes', () => {
    const clusters: ManagedClusterInfo[] = [
      {
        id: 'cl-1',
        name: 'Primary CCG Cluster',
        description: '',
        operational: true,
        status: 'NORMAL',
        ccgVersion: '2000_100',
        clientType: 'CCG',
        clientIds: ['va-1'],
        logConfiguration: null,
      },
    ];

    const prevVa: ManagedVaClient = {
      id: 'va-1',
      clusterId: 'cl-1',
      ipAddress: '10.0.1.15',
      status: 'NORMAL',
      version: '2000_100',
      name: 'va-1',
      hostname: 'localhost',
      ccgVersion: '2000_100',
      osVersion: '4757.2.3',
      lastSeen: '2026-12-10T14:00:00Z',
      sinceSeenMillis: 5000,
      healthStatus: 'NORMAL',
      healthErrors: [],
      healthWarnings: [],
      processes: [{ name: 'ccg', version: '2000_100', status: 'OK' }],
    };

    const nextVa: ManagedVaClient = {
      ...prevVa,
      status: 'WARNING',
      ccgVersion: '2001_200',
      healthWarnings: ['memory: High heap pressure'],
      processes: [
        { name: 'ccg', version: '2001_200', status: 'OK' },
        { name: 'charon', version: '3209', status: 'ERROR' },
      ],
    };

    const prevMap = new Map<string, ManagedVaClient>([['va-1', prevVa]]);
    const currMap = new Map<string, ManagedVaClient[]>([['cl-1', [nextVa]]]);

    const { entries, nextSnapshot } = buildVaHealthLogEntries(
      clusters,
      currMap,
      prevMap,
      '2026-12-10T14:30:00.000Z'
    );

    expect(nextSnapshot.get('va-1')?.ccgVersion).toBe('2001_200');
    expect(entries.some((e) => e.category === 'change' && e.component === 'va-status-transition')).toBe(true);
    expect(entries.some((e) => e.category === 'change' && e.component === 'ccg-version-change')).toBe(true);
    expect(entries.some((e) => e.category === 'process' && e.component === 'charon' && e.level === 'ERROR')).toBe(true);
    expect(entries.some((e) => e.category === 'indicator' && e.level === 'WARN')).toBe(true);
  });
});
