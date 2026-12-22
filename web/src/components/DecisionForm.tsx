import { usePastedImages } from './PastedImages.tsx';
import { nextImageNumber } from '../lib/attachments.ts';
import { useEffect, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import type { Point } from '../../../shared/types.ts';
import { diagnostic } from '../lib/diagnostics.ts';
import { tr } from '../lib/i18n.ts';

export type AnswerPoint = (
  pointId: string,
  body: { answer: string; rerunPoint: boolean; questionId: string; images?: File[]; firstImage?: number },
) => Promise<Point | false>;

// Context edits require a fresh confirmation, not a new draft. Replacing the question resets both.
export function decisionKey(point: Point) {
  const q = point.pendingQuestion;
  return JSON.stringify([point.id, q?.runId, q?.askedAt]);
}

// The review board and the point panel show the same question in turn. What was typed in one continues in the other.
const drafts = new Map<string, { text: string; images: File[]; reviewedId?: string }>();

export function DecisionForm({
  point, downstreamCount, onAnswer, disabled = false, autoAdvance = false, children,
}: {
  point: Point;
  downstreamCount: number;
  onAnswer: AnswerPoint;
  disabled?: boolean;
  autoAdvance?: boolean;
  children: ReactNode;
}) {
  const draftKey = decisionKey(point);
  const saved = drafts.get(draftKey);
  const [draft, updateDraft] = useState(saved?.text ?? '');
  const [reviewedId, setReviewedId] = useState(saved?.reviewedId ?? point.questionId);
  const images = usePastedImages(saved?.images);
  const hasImages = images.files.length > 0;
  const changed = (Boolean(draft) || hasImages) && reviewedId !== point.questionId;
  useEffect(() => {
    if (draft || hasImages) drafts.set(draftKey, { text: draft, images: images.files, reviewedId });
    else drafts.delete(draftKey);
  }, [draftKey, draft, reviewedId, images.files, hasImages]);
  function setDraft(value: string) {
    if (!draft && !hasImages) setReviewedId(point.questionId);
    updateDraft(value);
  }
  const [submitting, setSubmitting] = useState<'save' | 'run' | null>(null);
  const question = point.pendingQuestion;
  const workerQuestion = Boolean(question?.runId);
  const waitingForExit = Boolean(point.activeRunId);
  const answer = draft.trim();
  const busy = changed || !point.questionId || disabled || submitting !== null;

  async function submit(run: boolean, answer = draft.trim()) {
    if (!point.questionId || (!answer && !hasImages) || busy) return;
    setSubmitting(run ? 'run' : 'save');
    try {
      if (await onAnswer(point.id, { answer, rerunPoint: run, images: images.files, firstImage: nextImageNumber(point.prompt), questionId: point.questionId })) {
        // The form is often gone by now, so do not leave this to its next render.
        drafts.delete(draftKey);
        images.setFiles([]);
        setDraft('');
      }
    } finally {
      setSubmitting(null);
    }
  }

  if (question?.unconfirmedReply) {
    return (
      <div className="tf-point-decision">
        <div className="tf-decision-kicker">{tr('待拍板')}</div>
        {children}
        <div className="tf-decision-question">{tr('本次运行没有明确的最终回复。请核对以下文字。')}</div>
        <div className="tf-decision-question">{question.unconfirmedReply}</div>
        <div className="tf-decision-footer">
          <span>
            {tr('继续执行会调用 AI，可能消耗额度。')}
            {autoAdvance && downstreamCount > 0 && ' ' + tr('自动推进已开启，保存后就绪的下游仍可能自动继续运行。')}
          </span>
          <div className="tf-decision-buttons">
            <button type="button" className="tf-btn" disabled={busy} onClick={() => void submit(false, question.options[0])}>
              {tr('采用这段文字')}
            </button>
            <button type="button" className="tf-btn" disabled={busy} onClick={() => void submit(true, question.options[1])}>
              {tr('继续执行并给出最终回复')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  function action(run: boolean) {
    const primary = run === workerQuestion;
    const waitingSubmit = run && submitting === 'run' && waitingForExit;
    return (
      <button
        type={primary ? 'submit' : 'button'}
        className={primary ? 'tf-btn tf-btn-primary' : 'tf-btn'}
        disabled={(!answer && !hasImages) || busy}
        onClick={primary ? undefined : () => void submit(run)}
      >
        {submitting === (run ? 'run' : 'save') && <Loader2 size={14} className="animate-spin" />}
        <span>{waitingSubmit ? tr('等待退出并继续…') : run ? tr('确认并继续执行') : workerQuestion ? tr('只保存并结束本步') : tr('确认决定')}</span>
      </button>
    );
  }

  return (
    <form
      className="tf-point-decision"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(workerQuestion);
      }}
    >
      <div className="tf-decision-kicker">{tr('待拍板')}</div>
      {children}
      <div className="tf-decision-question">
        {question?.question || tr('请输入你的决定。')}
      </div>
      {changed && (
        <div role="alert">
          {tr('拍板依据已变化，草稿已保留。请核对最新内容再提交。')}
          <button type="button" className="tf-btn tf-btn-sm" disabled={disabled || submitting !== null}
            onClick={() => setReviewedId(point.questionId)}>{tr('已重新核对')}</button>
        </div>
      )}
      {question?.answeredAt && (
        <div className="tf-decision-previous">
          <div>
            {tr('前面的内容变了，请重新确认。')}
            {point.staleReason && ' ' + tr('原因：{0}', diagnostic(point.staleReason))}
          </div>
          {question.answer && (
            <>
              <div>{tr('你上次的决定：{0}', question.answer)}</div>
              <button type="button" className="tf-btn tf-btn-sm" disabled={busy || hasImages} onClick={() => void submit(false, question.answer)}>
                {tr('维持原决定')}
              </button>
            </>
          )}
        </div>
      )}
      {!!question?.options.length && (
        <div className="tf-decision-buttons">
          {question.options.map((option, index) => (
            <button
              key={index}
              type="button"
              className="tf-btn tf-btn-sm"
              aria-pressed={draft === option}
              disabled={busy}
              onClick={() => setDraft(option)}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      <textarea
        className="tf-textarea"
        rows={2}
        placeholder={tr('输入决策答复…')}
        value={draft}
        onPaste={event => { if (images.onPaste(event) && !draft && !hasImages) setReviewedId(point.questionId); }}
        onChange={(event) => setDraft(event.target.value)}
        disabled={busy}
        required={!hasImages}
      />
      {images.preview(busy)}
      <div className="tf-decision-footer">
        <span>
          {downstreamCount
            ? tr('决定将锁定，AI 规划不会静默改写。影响 {0} 个下游探索点。', downstreamCount)
            : tr('没有下游探索点。只保存将结束本分支。')}
          {' '}
          {waitingForExit
            ? tr('提问的进程仍在运行，系统会自动停止它。若已提交「确认并继续执行」，可点击「停止」缩短等待。')
            : tr('继续执行会调用 AI，可能消耗额度。')}
          {autoAdvance && downstreamCount > 0 && ' ' + tr('自动推进已开启，保存后就绪的下游仍可能自动继续运行。')}
        </span>
        <div className="tf-decision-buttons">
          {action(false)}
          {action(true)}
        </div>
      </div>
    </form>
  );
}
