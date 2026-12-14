import { describe, expect, it } from 'vitest';
import { syncHistoryGoalChange, syncHistoryResultDetail } from '../src/components/SyncAdmin';
import { syncHistoryStatusClass, syncInterrupted } from '../src/components/admin/text';

const goals = (covered: number, qualified: number) => ({
  total: { current: 20_000, target: 20_000, met: true },
  administrativeCoverage: { actual: 90, target: 90, met: true, covered, total: 200 },
  regionalMinimums: {
    actual: 80, target: 100, met: false,
    lowest: { level: 3, minimum: 5, total: 200, covered, qualified, coverageRatio: 90, floorRatio: 40 },
    level1: null, level2: null, overrides: { satisfied: 0, total: 0, met: true }
  }
});

const historyItem = (overrides: Record<string, unknown> = {}) => ({
  id: 'sync-fixture', kind: 'address-pool', countryCode: 'JP', sourceId: 'japan-abr-residential',
  trigger: 'queue', status: 'running', createdAt: '2026-08-07T00:00:00Z', startedAt: '2026-08-07T00:00:00Z',
  completedAt: null, heartbeatAt: null, deadlineAt: null, beforeCount: 19_533, afterCount: null, netGrowth: null,
  errorCode: null, errorMessage: null, ...overrides
}) as Parameters<typeof syncHistoryGoalChange>[0];

describe('sync history presentation', () => {
  it.each([['SYNC_SOURCE_NOT_EXECUTED', '未执行'], ['SYNC_SOURCE_SKIPPED', '已跳过']])('does not report %s as a failure', (errorCode, label) => {
    expect(syncHistoryResultDetail(historyItem({ status: 'cancelled', errorCode }), 'zh-CN')).toBe(label);
  });

  it('does not invent negative goal changes for a running task without a final snapshot', () => {
    const item = historyItem({ beforeGoals: goals(146, 64), afterGoals: null });
    expect(syncHistoryGoalChange(item, 'zh-CN')).toBe('');
  });

  it('shows completed goal progress even when total address growth is zero', () => {
    const item = historyItem({
      status: 'succeeded', completedAt: '2026-08-07T00:05:00Z', afterCount: 19_533, netGrowth: 0,
      beforeGoals: goals(146, 64), afterGoals: goals(150, 67)
    });
    expect(syncHistoryGoalChange(item, 'zh-CN')).toBe('覆盖节点 +4 · 达标节点 +3');
  });

  it('labels accepted candidates as quality-passed records rather than net growth', () => {
    const item = historyItem({ candidateCount: 2_500, acceptedCount: 2_000, rejectedCount: 500 });
    expect(syncHistoryResultDetail(item, 'zh-CN')).toBe('候选 2,500 · 质量通过 2,000 · 拒绝 500');
    expect(syncHistoryResultDetail(item, 'en')).toBe('Candidates 2,500 · Quality passed 2,000 · Rejected 500');
  });

  it('marks restart interruptions separately and reports rows kept before the failure', () => {
    const item = historyItem({
      status: 'failed', completedAt: '2026-10-03T03:39:29Z', afterCount: 19_071, netGrowth: 162, failurePhase: 'materialize',
      errorCode: 'SYNC_JOB_INTERRUPTED', errorMessage: 'Address synchronization aborted'
    });
    expect(syncInterrupted(item)).toBe(true);
    expect(syncHistoryStatusClass(item.status, item.errorCode)).toBe('quota_wait');
    expect(syncHistoryResultDetail(item, 'zh-CN')).toBe('已保留 +162 条已通过质量校验的地址 · 数据准备 · 因重启或部署中断，已自动重新排队');
    const lockFailure = historyItem({ status: 'failed', netGrowth: 0, failurePhase: 'coverage', errorCode: '55P03', errorMessage: 'lock timeout' });
    expect(syncInterrupted(lockFailure)).toBe(false);
    expect(syncHistoryStatusClass(lockFailure.status, lockFailure.errorCode)).toBe('failed');
    expect(syncHistoryResultDetail(lockFailure, 'zh-CN')).toBe('覆盖统计 · 数据库锁等待超时');
  });

  it('shows localized failure categories instead of raw worker messages and server paths', () => {
    const timeout = historyItem({ status: 'failed', netGrowth: 0, failurePhase: 'materialize', errorCode: 'SYNC_PROCESS_TIMEOUT',
      errorMessage: '/srv/address/venv/bin/python exceeded 4500000ms' });
    expect(syncHistoryResultDetail(timeout, 'zh-CN')).toBe('数据准备 · 超过处理时间上限');
    expect(syncHistoryResultDetail(timeout, 'en')).not.toContain('/srv/');
    const china = historyItem({ status: 'failed', netGrowth: 0, failurePhase: null, errorCode: 'CHINA_SYNC_WORKER', errorMessage: 'CHINA_SYNC_JOB_TIMEOUT' });
    expect(syncHistoryResultDetail(china, 'en')).toBe('Exceeded the processing time limit');
    const unknown = historyItem({ status: 'failed', netGrowth: 0, failurePhase: 'interrupted', errorCode: 'error', errorMessage: 'column does not exist' });
    expect(syncHistoryResultDetail(unknown, 'zh-CN')).toBe('同步失败（error）');
    expect(syncHistoryResultDetail(historyItem({ status: 'failed', netGrowth: 0, errorCode: '57014', errorMessage: 'canceling statement' }), 'en'))
      .toBe('Database statement timed out');
  });
});
