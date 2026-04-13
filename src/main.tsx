import React from 'react';
import ReactDOM from 'react-dom/client';
import { WebEntryShell } from './web-entry/WebEntryShell';
import { logStartupTrace } from './utils/startupTrace';
import './styles/global.css';

logStartupTrace('main module evaluated');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WebEntryShell />
  </React.StrictMode>
);
