import { memo, useMemo } from 'react';
import { tokenizeCodeLines, type SyntaxToken } from '../utils/syntaxHighlight';

interface HighlightedCodeProps {
  code: string;
  language?: string;
  streaming?: boolean;
  className?: string;
}

function renderTokens(tokens: SyntaxToken[]) {
  if (tokens.length === 0 || (tokens.length === 1 && tokens[0]!.text === '')) {
    return '\u00a0';
  }
  return tokens.map((tok, idx) =>
    tok.kind === 'plain' ? (
      tok.text
    ) : (
      <span key={idx} className={`syn-${tok.kind}`}>
        {tok.text}
      </span>
    )
  );
}

const CodeLine = memo(function CodeLine({
  tokens,
  streaming,
}: {
  tokens: SyntaxToken[];
  streaming: boolean;
}) {
  return (
    <span className={streaming ? 'code-line' : undefined} style={{ display: 'block' }}>
      {renderTokens(tokens)}
    </span>
  );
});

/**
 * Synchronous, zero-flicker syntax-highlighted `<pre>` block compatible with
 * Quiet Agent's streaming `.code-line` ink reveal and all 6 paper themes.
 */
export const HighlightedCode = memo(function HighlightedCode({
  code,
  language = '',
  streaming = false,
  className,
}: HighlightedCodeProps) {
  const tokenizedLines = useMemo(
    () => tokenizeCodeLines(code, language, { streaming }),
    [code, language, streaming]
  );

  return (
    <pre className={className}>
      {tokenizedLines.map((tokens, i) => (
        <CodeLine key={i} tokens={tokens} streaming={streaming} />
      ))}
    </pre>
  );
});
