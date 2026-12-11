import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/common/ErrorBoundary';
import { ToastProvider } from './components/common/Toast';
// 顺序有意义：tokens（变量）→ app（既有 wb-/ide- 界面）→ globals（Tailwind 与 shadcn 语义层）。
// globals 放最后，shadcn 组件的工具类才能盖住 common.css 的元素级 button/input 规则；
// 反过来会让新组件继承旧按钮底色。既有组件不带工具类，因此不受影响。
import './styles/tokens.css';
import './styles/app.css';
import './styles/globals.css';

const container = document.getElementById('root');
if (!container) throw new Error('页面缺少 #root 容器，检查 index.html');

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <ToastProvider>
        <App />
      </ToastProvider>
    </ErrorBoundary>
  </StrictMode>,
);
