import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  variant?: 'app' | 'inline';
  title?: string;
  fallbackText?: string;
  resetKey?: string | number | null;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * Paper-styled React Error Boundary using only theme CSS variables (zero hardcoded hex).
 * Prevents malformed Markdown, Mermaid, KaTeX, or artifact items from white-screening the app.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary] Caught render error:', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  private handleReset = () => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { variant = 'inline', title, fallbackText } = this.props;
    if (variant === 'app') {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
            background: 'var(--bg-shell)',
            color: 'var(--text-primary)',
            fontFamily: 'var(--font-sans)',
          }}
        >
          <div
            style={{
              maxWidth: 460,
              width: '100%',
              padding: '24px 26px',
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-lg, 14px)',
              boxShadow: 'var(--shadow-popover, none)',
            }}
          >
            <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>
              {title ?? '界面渲染遇到意外错误'}
            </div>
            <div
              style={{
                fontSize: 12.5,
                lineHeight: 1.6,
                color: 'var(--text-secondary)',
                marginBottom: 16,
                wordBreak: 'break-word',
              }}
            >
              {this.state.errorMessage || '请尝试重新载入界面，您的对话与配置已安全保存在本地。'}
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button
                type="button"
                className="quiet-btn-primary"
                onClick={() => window.location.reload()}
              >
                重新载入
              </button>
              <button type="button" className="quiet-btn-ghost" onClick={this.handleReset}>
                尝试恢复
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        style={{
          padding: '12px 14px',
          borderRadius: 'var(--radius-md, 10px)',
          border: '1px solid var(--border-subtle)',
          background: 'var(--bg-elevated, var(--bg-canvas))',
          color: 'var(--text-secondary)',
          fontFamily: 'var(--font-sans)',
          fontSize: 12.5,
          lineHeight: 1.6,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            marginBottom: fallbackText ? 8 : 0,
          }}
        >
          <span>{title ?? '该内容块渲染失败，已切换为纯文本降级显示'}</span>
          <button
            type="button"
            className="quiet-btn-ghost"
            style={{ padding: '2px 8px', fontSize: 11.5 }}
            onClick={this.handleReset}
          >
            重试渲染
          </button>
        </div>
        {fallbackText ? (
          <pre
            style={{
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              color: 'var(--text-primary)',
              maxHeight: 320,
              overflow: 'auto',
            }}
          >
            {fallbackText}
          </pre>
        ) : null}
      </div>
    );
  }
}
