import { memo, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
} from 'lucide-react';
import type { UserQuestionAnswer, UserQuestionItem, UserQuestionResolution } from '@quiet-agent/core';
import type { QuestionItemState } from '../data/seedData';
import { GlisseSegmented } from './GlisseSegmented';

interface DraftAnswerState {
  selectedOptions: string[];
  customText: string;
}

function isQuestionAnswered(q: UserQuestionItem, ans: DraftAnswerState | undefined): boolean {
  if (!ans) return false;
  return ans.selectedOptions.length > 0 || ans.customText.trim().length > 0;
}

function formatAnswerLine(ans: UserQuestionAnswer): string {
  const parts: string[] = [];
  if (ans.selectedOptions.length > 0) {
    parts.push(ans.selectedOptions.join('、'));
  }
  if (ans.customText?.trim()) {
    parts.push(ans.customText.trim());
  }
  return parts.length > 0 ? parts.join(' · ') : '未作答';
}

export const QuestionStack = memo(function QuestionStack({
  questions,
  onResolve,
}: {
  questions: QuestionItemState[];
  onResolve: (questionId: string, resolution: UserQuestionResolution) => void;
}) {
  if (questions.length === 0) return null;
  return (
    <div className="question-stack">
      {questions.map((item) => (
        <QuestionCard
          key={item.id}
          item={item}
          onResolve={(resolution) => onResolve(item.id, resolution)}
        />
      ))}
    </div>
  );
});

export const QuestionCard = memo(function QuestionCard({
  item,
  onResolve,
}: {
  item: QuestionItemState;
  onResolve: (resolution: UserQuestionResolution) => void;
}) {
  const { spec } = item;
  const [activeIndex, setActiveIndex] = useState(0);
  const [expandedResolved, setExpandedResolved] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, DraftAnswerState>>(() => {
    const initial: Record<string, DraftAnswerState> = {};
    for (const q of spec.questions) {
      initial[q.id] = { selectedOptions: [], customText: '' };
    }
    return initial;
  });

  const safeIndex = Math.min(activeIndex, Math.max(0, spec.questions.length - 1));
  const currentQ = spec.questions[safeIndex];

  const allRequiredAnswered = useMemo(
    () =>
      spec.questions.every(
        (q) => !q.required || isQuestionAnswered(q, drafts[q.id])
      ),
    [spec.questions, drafts]
  );

  const stepSegmentOptions = useMemo(
    () =>
      spec.questions.map((q, idx) => {
        const answered = isQuestionAnswered(q, drafts[q.id]);
        return {
          value: String(idx),
          label: `${idx + 1}${answered ? ' ·' : ''}`,
        };
      }),
    [spec.questions, drafts]
  );

  const updateDraft = (questionId: string, updater: (prev: DraftAnswerState) => DraftAnswerState) => {
    setDrafts((prev) => {
      const existing = prev[questionId] ?? { selectedOptions: [], customText: '' };
      return {
        ...prev,
        [questionId]: updater(existing),
      };
    });
  };

  const handleToggleOption = (q: UserQuestionItem, label: string) => {
    updateDraft(q.id, (prev) => {
      if (q.selectionMode === 'single') {
        const already = prev.selectedOptions.includes(label);
        return {
          ...prev,
          selectedOptions: already ? [] : [label],
        };
      }
      const exists = prev.selectedOptions.includes(label);
      return {
        ...prev,
        selectedOptions: exists
          ? prev.selectedOptions.filter((v) => v !== label)
          : [...prev.selectedOptions, label],
      };
    });
  };

  const buildAnswers = (): UserQuestionAnswer[] =>
    spec.questions.map((q) => {
      const d = drafts[q.id] ?? { selectedOptions: [], customText: '' };
      const trimmedCustom = d.customText.trim();
      return {
        questionId: q.id,
        question: q.question,
        selectedOptions: [...d.selectedOptions],
        ...(trimmedCustom ? { customText: trimmedCustom } : {}),
      };
    });

  const handleSubmit = () => {
    onResolve({
      status: 'submitted',
      answers: buildAnswers(),
    });
  };

  const handleSkip = () => {
    onResolve({
      status: 'skipped',
      answers: buildAnswers(),
    });
  };

  const isResolved = item.phase === 'resolved';
  const res = item.resolution;
  const isSkipped = res?.status === 'skipped';
  const isCancelled = res?.status === 'cancelled';
  const answeredList = (res?.answers ?? []).filter(
    (a) => a.selectedOptions.length > 0 || Boolean(a.customText?.trim())
  );
  const headline = isCancelled
    ? '提问已取消'
    : isSkipped
      ? '已跳过提问'
      : `已回答 ${answeredList.length || spec.questions.length} 题`;
  const preview = isCancelled
    ? '随本次会话中断'
    : isSkipped
      ? spec.title ?? spec.questions[0]?.question ?? ''
      : answeredList.map((a) => formatAnswerLine(a)).join(' · ') ||
        spec.title ||
        '已提交';

  const hasMultipleQuestions = spec.questions.length > 1;
  const isLastStep = safeIndex === spec.questions.length - 1;
  const curDraft = currentQ ? (drafts[currentQ.id] ?? { selectedOptions: [], customText: '' }) : { selectedOptions: [], customText: '' };
  const modeHint = currentQ
    ? currentQ.selectionMode === 'multiple'
      ? '可多选'
      : currentQ.selectionMode === 'single'
        ? '单选'
        : '自由输入'
    : '';

  return (
    <AnimatePresence mode="wait" initial={false}>
      {isResolved ? (
        <motion.div
          key="resolved"
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          className={`question-resolved${expandedResolved ? ' open' : ''}`}
        >
          <button
            type="button"
            className="question-resolved-toggle"
            aria-expanded={expandedResolved}
            onClick={() => setExpandedResolved((v) => !v)}
          >
            {isSkipped || isCancelled ? (
              <MessageSquare size={13} strokeWidth={1.6} className="question-resolved-ico skipped" />
            ) : (
              <CheckCircle2 size={13.5} strokeWidth={1.7} className="question-resolved-ico" />
            )}
            <span className="question-resolved-headline">{headline}</span>
            {preview && (
              <span className="question-resolved-summary truncate" title={preview}>
                {preview}
              </span>
            )}
            <ChevronDown size={13} strokeWidth={1.5} className="question-resolved-chevron" />
          </button>

          <div className="question-resolved-body-shell" aria-hidden={!expandedResolved}>
            <div className="question-resolved-body-inner">
              <div className="question-resolved-list">
                {spec.questions.map((q) => {
                  const matched = (res?.answers ?? []).find((a) => a.questionId === q.id);
                  return (
                    <div key={q.id} className="question-resolved-qa">
                      <div className="question-resolved-q">{q.question}</div>
                      <div className="question-resolved-a">
                        {matched ? formatAnswerLine(matched) : isSkipped ? '已跳过' : '未作答'}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </motion.div>
      ) : currentQ ? (
        <motion.div
          key="pending"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4, scale: 0.99 }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          className="question-card"
          role="region"
          aria-label={spec.title ?? '交互提问'}
        >
          <div className="question-card-head">
            <div className="question-head-meta">
              <div className="question-head-title">{spec.title ?? '需要您的确认'}</div>
              {spec.description && <div className="question-head-desc">{spec.description}</div>}
            </div>
            {hasMultipleQuestions && (
              <div className="question-head-right">
                <span className="question-progress-text mono">
                  {safeIndex + 1} / {spec.questions.length}
                </span>
                <div className="question-step-seg">
                  <GlisseSegmented<string>
                    value={String(safeIndex)}
                    onChange={(v) => setActiveIndex(Number(v))}
                    options={stepSegmentOptions}
                  />
                </div>
              </div>
            )}
          </div>

          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={currentQ.id}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              className="question-body"
            >
              <div className="question-prompt-row">
                <div className="question-prompt-text">
                  {currentQ.question}
                  {!currentQ.required && (
                    <span className="question-optional-tag">（选填）</span>
                  )}
                </div>
                <span className="question-mode-hint">{modeHint}</span>
              </div>

              {currentQ.options.length > 0 && (
                <div
                  className="question-options"
                  role={currentQ.selectionMode === 'single' ? 'radiogroup' : 'group'}
                  aria-label={currentQ.question}
                >
                  {currentQ.options.map((opt) => {
                    const isSelected = curDraft.selectedOptions.includes(opt.label);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        role={currentQ.selectionMode === 'single' ? 'radio' : 'checkbox'}
                        aria-checked={isSelected}
                        className={`question-option${isSelected ? ' selected' : ''}`}
                        onClick={() => handleToggleOption(currentQ, opt.label)}
                      >
                        <span
                          className={`question-indicator ${
                            currentQ.selectionMode === 'single' ? 'single' : 'multiple'
                          }`}
                        >
                          {currentQ.selectionMode === 'single' ? (
                            <span className="question-indicator-dot" />
                          ) : (
                            <Check size={10} strokeWidth={2.6} className="question-indicator-check" />
                          )}
                        </span>
                        <span className="question-option-content">
                          <span className="question-option-head">
                            <span className="question-option-label">{opt.label}</span>
                            {opt.recommended && <span className="question-option-badge">推荐</span>}
                          </span>
                          {opt.description && (
                            <span className="question-option-desc">{opt.description}</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {(currentQ.selectionMode === 'text' || currentQ.allowCustomInput) && (
                <div className="question-custom-wrap">
                  <textarea
                    className="question-custom-input"
                    rows={currentQ.selectionMode === 'text' ? 2 : 1}
                    value={curDraft.customText}
                    placeholder={
                      currentQ.placeholder ??
                      (currentQ.options.length > 0 ? '其他补充说明（可选）…' : '请输入您的回答…')
                    }
                    onChange={(e) => {
                      const val = e.target.value;
                      updateDraft(currentQ.id, (prev) => ({ ...prev, customText: val }));
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && allRequiredAnswered) {
                        e.preventDefault();
                        handleSubmit();
                      }
                    }}
                  />
                </div>
              )}
            </motion.div>
          </AnimatePresence>

          <div className="question-footer">
            <div className="question-footer-left">
              <button type="button" className="btn-ghost question-footer-btn" onClick={handleSkip}>
                <span>跳过</span>
              </button>
            </div>

            <div className="question-footer-right">
              {hasMultipleQuestions && safeIndex > 0 && (
                <button
                  type="button"
                  className="btn-subtle question-footer-btn"
                  onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft size={13} strokeWidth={1.7} />
                  <span>上一题</span>
                </button>
              )}
              {hasMultipleQuestions && !isLastStep ? (
                <button
                  type="button"
                  className="btn-primary question-footer-btn"
                  onClick={() => setActiveIndex((i) => Math.min(spec.questions.length - 1, i + 1))}
                >
                  <span>下一题</span>
                  <ChevronRight size={13} strokeWidth={1.7} />
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary question-footer-btn"
                  disabled={!allRequiredAnswered}
                  onClick={handleSubmit}
                >
                  <Check size={13} strokeWidth={2} />
                  <span>提交回答</span>
                </button>
              )}
            </div>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
});
