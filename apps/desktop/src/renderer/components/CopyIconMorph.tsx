import { Check, Copy } from 'lucide-react';

/**
 * Smooth in-place crossfade + micro-scale + blur morph between Copy and Check icons.
 * Both layers remain mounted so entering AND returning transitions are equally silky.
 */
export function CopyIconMorph({
  copied,
  size = 15,
}: {
  copied: boolean;
  size?: number;
}) {
  return (
    <span className="copy-morph-stack" style={{ width: size, height: size }} aria-hidden="true">
      <span className={`copy-morph-layer${copied ? ' is-hidden' : ' is-shown'}`}>
        <Copy size={size} strokeWidth={1.5} />
      </span>
      <span className={`copy-morph-layer copy-morph-check${copied ? ' is-shown' : ' is-hidden'}`}>
        <Check size={size} strokeWidth={2} />
      </span>
    </span>
  );
}
