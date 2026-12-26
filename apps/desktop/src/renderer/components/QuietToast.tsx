import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { AlertCircle, AlertTriangle, Check, Info, Loader2 } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';

type ToastTone = 'success' | 'danger' | 'warning' | 'loading' | 'info';

function inferToastTone(message: string): ToastTone {
  if (/^正在|压缩中|加载中/.test(message)) return 'loading';
  if (/失败|无法|错误|不支持|请先停止|请等待/.test(message)) return 'danger';
  if (/暂无|未标注|已跳过|建议/.test(message)) return 'warning';
  if (/^已|成功|重置/.test(message)) return 'success';
  return 'info';
}

function ToastIcon({ tone }: { tone: ToastTone }) {
  switch (tone) {
    case 'loading':
      return <Loader2 size={13.5} strokeWidth={2} className="toast-spin" />;
    case 'success':
      return <Check size={13.5} strokeWidth={2} />;
    case 'danger':
      return <AlertCircle size={13.5} strokeWidth={2} />;
    case 'warning':
      return <AlertTriangle size={13.5} strokeWidth={2} />;
    default:
      return <Info size={13.5} strokeWidth={2} />;
  }
}

export function QuietToast() {
  const toastMessage = useAppStore((s) => s.toastMessage);
  const toastId = useAppStore((s) => s.toastId);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const reducedMotion = useReducedMotion();

  const tone: ToastTone = toastMessage ? inferToastTone(toastMessage) : 'info';

  return (
    <div className="toast-viewport" aria-live="polite" aria-atomic="true">
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            key="quiet-toast"
            layout
            role="status"
            title="点击关闭"
            className={`toast glass-surface toast-tone-${tone}`}
            onClick={dismissToast}
            initial={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, y: 12, scale: 0.94, filter: 'blur(4px)' }
            }
            animate={
              reducedMotion
                ? { opacity: 1 }
                : { opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }
            }
            exit={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, y: 6, scale: 0.96, filter: 'blur(3px)' }
            }
            transition={
              reducedMotion
                ? { duration: 0.14 }
                : {
                    layout: { type: 'spring', stiffness: 480, damping: 36 },
                    opacity: { duration: 0.16 },
                    filter: { duration: 0.18 },
                    y: { type: 'spring', stiffness: 460, damping: 32, mass: 0.72 },
                    scale: { type: 'spring', stiffness: 460, damping: 32, mass: 0.72 },
                  }
            }
            whileHover={reducedMotion ? undefined : { y: -1 }}
            whileTap={reducedMotion ? undefined : { scale: 0.97 }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.div
                key={toastId}
                className="toast-content"
                initial={
                  reducedMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: 6, filter: 'blur(2px)' }
                }
                animate={
                  reducedMotion
                    ? { opacity: 1 }
                    : { opacity: 1, y: 0, filter: 'blur(0px)' }
                }
                exit={
                  reducedMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: -6, filter: 'blur(2px)' }
                }
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              >
                <motion.span
                  className="toast-icon"
                  aria-hidden="true"
                  initial={
                    reducedMotion
                      ? false
                      : { scale: 0.65, rotate: tone === 'loading' ? 0 : -12 }
                  }
                  animate={reducedMotion ? undefined : { scale: 1, rotate: 0 }}
                  transition={
                    reducedMotion
                      ? undefined
                      : { type: 'spring', stiffness: 520, damping: 24, delay: 0.03 }
                  }
                >
                  <ToastIcon tone={tone} />
                </motion.span>
                <span className="toast-text">{toastMessage}</span>
              </motion.div>
            </AnimatePresence>
            {!reducedMotion && tone !== 'loading' && (
              <motion.span
                key={`bar-${toastId}`}
                className="toast-progress"
                aria-hidden="true"
                initial={{ scaleX: 1 }}
                animate={{ scaleX: 0 }}
                transition={{ duration: 2.2, ease: 'linear' }}
              />
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
