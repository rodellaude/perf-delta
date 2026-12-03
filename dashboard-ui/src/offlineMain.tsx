/**
 * Offline Single-File Report entry point (`dashboard-ui/src/offlineMain.tsx`).
 * Renders the exact same React + Tailwind + Recharts + Lucide App component
 * hydrated from `<script id="perf-delta-offline-data" type="application/json">`.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
