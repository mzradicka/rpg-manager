/**
 * SPA entry point: mounts `<App />` (the history-API router) into `#root`.
 */

import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<App />);
}
