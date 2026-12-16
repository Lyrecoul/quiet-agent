import type { UserQuestionGate, UserQuestionResolution } from './types.js';

/**
 * In-memory user question gate used by Electron Main IPC (`run:resolveQuestion`) and tests.
 * Suspends an agent run cleanly on `ask_user_question` until the user submits/skips or aborts.
 */
export class PendingQuestionRegistry implements UserQuestionGate {
  private readonly waiters = new Map<string, (resolution: UserQuestionResolution) => void>();

  waitForAnswer(questionId: string, signal: AbortSignal): Promise<UserQuestionResolution> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }

      const onAbort = () => {
        this.waiters.delete(questionId);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.waiters.set(questionId, (resolution) => {
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(questionId);
        resolve(resolution);
      });
    });
  }

  resolve(questionId: string, resolution: UserQuestionResolution): boolean {
    const fn = this.waiters.get(questionId);
    if (!fn) return false;
    fn(resolution);
    return true;
  }
}
