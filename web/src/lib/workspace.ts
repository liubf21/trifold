import { ApiError } from './api.ts';
import { tr } from './i18n.ts';

type Conflict = { kind: 'git'; marker: string }
  | { kind: 'live_run'; goalId: string; pointId: string; runId: string };

// Retry only the rejected launch, never a preceding create, edit or a whole ready wave.
export async function confirmWorkspace<T>(launch: (force?: true) => Promise<T>): Promise<T | null> {
  try {
    return await launch();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    const detail = error.detail as { code?: string; cwd?: string; conflicts?: Conflict[] } | null;
    if (detail?.code !== 'WORKSPACE_CONFLICT' || !detail.cwd || !Array.isArray(detail.conflicts) ||
        !detail.conflicts.length) throw error;
    const items = detail.conflicts.map(conflict => {
      if (conflict?.kind === 'git' && conflict.marker) return 'Git · ' + conflict.marker;
      if (conflict?.kind === 'live_run' && conflict.goalId && conflict.pointId && conflict.runId) {
        return tr('运行中：{0} / {1} / {2}', conflict.goalId, conflict.pointId, conflict.runId);
      }
      throw error;
    });
    if (!window.confirm(tr('工作区冲突：{0}\n{1}\n\n继续可能覆盖其他修改或干扰 Git 操作。仍要强制运行吗？',
      detail.cwd, items.join('\n')))) return null;
    return launch(true);
  }
}
