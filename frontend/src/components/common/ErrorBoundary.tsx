import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface State { error: Error | null }

interface Props {
  children: ReactNode;
  /** 出错时显示的范围名：不传就是整个工作台。 */
  scope?: string;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('工作台渲染错误：', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const scoped = this.props.scope !== undefined;
    return (
      <div className={scoped ? 'wb-view-error' : 'wb-fatal'} role="alert">
        <div className="wb-fatal-mark">渲染中断</div>
        <h1>{scoped ? `「${this.props.scope}」视图无法继续渲染` : '工作台遇到无法继续的错误'}</h1>
        <pre>{error.message}</pre>
        <div className="row">
          <button type="button" onClick={() => this.setState({ error: null })}>重试渲染</button>
          <button type="button" onClick={() => window.location.reload()}>重新加载页面</button>
        </div>
        <div className="muted">其它视图与终端仍然可用。</div>
      </div>
    );
  }
}
