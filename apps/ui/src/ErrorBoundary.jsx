import React from 'react';

export class ErrorBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error('JHarness render failed', error, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return <main className="render-error" role="alert">
        <h1>界面遇到错误</h1>
        <p>可以重试显示，或重新加载窗口。正在执行的后台任务会继续运行。</p>
        <div>
          <button type="button" className="primary" onClick={() => this.setState({ failed: false })}>重试显示</button>
          <button type="button" className="secondary" onClick={() => window.location.reload()}>重新加载窗口</button>
        </div>
      </main>;
    }
    return this.props.children;
  }
}
