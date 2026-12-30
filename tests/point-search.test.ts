import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterIndexedLinkCandidates,
  filterLinkCandidates,
  indexLinkCandidates,
  type LinkCandidate,
} from '../web/src/lib/point-search.ts';

const tasksById = new Map([
  ['t_main', { title: 'Checkout Flow' }],
  ['t_auth', { title: 'Auth & Security' }],
  ['t_zh', { title: '12.23-12.25bugfix' }],
]);

const points: LinkCandidate[] = [
  { id: 'p_100', title: 'Audit retry loop', prompt: 'Inspect duplicate charges', taskId: 't_main' },
  { id: 'p_200', title: 'OAuth token refresh', prompt: 'Handle expired sessions gracefully', taskId: 't_auth' },
  { id: 'p_300', title: 'Retry backoff tuning', prompt: 'Tune exponential backoff for checkout', taskId: 't_main' },
  { id: 'p_400', title: '添加上下游搜索能力', prompt: '允许先搜索再选择探索点', taskId: 't_zh' },
  { id: 'p_500', title: 'Verify database migrations', prompt: 'Check retry ledger table indexes', taskId: 't_auth' },
];

test('empty query preserves order or prioritizes preferredTaskId stably', () => {
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, '').map((p) => p.id),
    ['p_100', 'p_200', 'p_300', 'p_400', 'p_500'],
  );
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, '   ', { preferredTaskId: 't_auth' }).map((p) => p.id),
    ['p_200', 'p_500', 'p_100', 'p_300', 'p_400'],
  );
});

test('ranks title prefix > title substring > multi-token title/task > id > prompt', () => {
  // "retry": p_300 starts with "Retry", p_100 contains "retry" in title, p_500 only mentions "retry" in prompt.
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, 'retry').map((p) => p.id),
    ['p_300', 'p_100', 'p_500'],
  );
});

test('supports multi-token queries spanning title and task name (including CJK)', () => {
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, 'bugfix 搜索').map((p) => p.id),
    ['p_400'],
  );
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, 'auth token').map((p) => p.id),
    ['p_200'],
  );
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, 'checkout retry').map((p) => p.id),
    ['p_100', 'p_300'],
  );
});

test('matches by point ID and returns empty array when nothing matches', () => {
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, 'p_200').map((p) => p.id),
    ['p_200'],
  );
  assert.deepEqual(
    filterLinkCandidates(points, tasksById, 'nonexistent-keyword'),
    [],
  );
});

test('uses preferredTaskId as a tie-breaker within equal match rank', () => {
  const sameRank: LinkCandidate[] = [
    { id: 'p_a', title: 'Fix API timeout', prompt: '', taskId: 't_main' },
    { id: 'p_b', title: 'Fix API rate limit', prompt: '', taskId: 't_auth' },
  ];
  assert.deepEqual(
    filterLinkCandidates(sameRank, tasksById, 'api', { preferredTaskId: 't_auth' }).map((p) => p.id),
    ['p_b', 'p_a'],
  );
});

test('pre-indexed haystacks can be reused across multiple queries', () => {
  const indexed = indexLinkCandidates(points, tasksById);
  assert.deepEqual(
    filterIndexedLinkCandidates(indexed, 'retry').map((p) => p.id),
    ['p_300', 'p_100', 'p_500'],
  );
  assert.deepEqual(
    filterIndexedLinkCandidates(indexed, 'bugfix 搜索').map((p) => p.id),
    ['p_400'],
  );
  assert.deepEqual(
    filterIndexedLinkCandidates(indexed, '', { preferredTaskId: 't_auth' }).map((p) => p.id),
    ['p_200', 'p_500', 'p_100', 'p_300', 'p_400'],
  );
});
