import { useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';

interface AnimatedTracePillProps {
  text: string;
  className: string;
  maxInnerWidth?: number;
}

export function AnimatedTracePill({
  text,
  className,
  maxInnerWidth,
}: AnimatedTracePillProps) {
  const sizerRef = useRef<HTMLSpanElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const reducedMotion = useReducedMotion();

  useLayoutEffect(() => {
    const raw = sizerRef.current?.getBoundingClientRect().width ?? 0;
    const next = Math.ceil(maxInnerWidth ? Math.min(raw, maxInnerWidth) : raw);
    if (next > 0) {
      setMeasuredWidth(next);
    }
  }, [text, maxInnerWidth]);

  return (
    <span className={`${className} trace-animated-pill`}>
      <span ref={sizerRef} className="trace-pill-sizer" aria-hidden="true">
        {text}
      </span>
      <motion.span
        className="trace-pill-viewport"
        initial={false}
        animate={measuredWidth !== null ? { width: measuredWidth } : undefined}
        transition={
          reducedMotion
            ? { duration: 0 }
            : { type: 'spring', stiffness: 420, damping: 34, mass: 0.7 }
        }
      >
        <AnimatePresence mode="sync" initial={false}>
          <motion.span
            key={text}
            className="trace-pill-text"
            initial={
              reducedMotion
                ? { opacity: 0 }
                : { y: '105%', opacity: 0, filter: 'blur(2px)' }
            }
            animate={
              reducedMotion
                ? { opacity: 1 }
                : { y: '0%', opacity: 1, filter: 'blur(0px)' }
            }
            exit={
              reducedMotion
                ? { opacity: 0 }
                : { y: '-105%', opacity: 0, filter: 'blur(2px)' }
            }
            transition={
              reducedMotion
                ? { duration: 0.12 }
                : { duration: 0.22, ease: [0.22, 1, 0.36, 1] }
            }
          >
            {text}
          </motion.span>
        </AnimatePresence>
      </motion.span>
    </span>
  );
}
