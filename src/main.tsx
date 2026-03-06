import React from 'react';
import ReactDOM from 'react-dom/client';
import { WebEntryShell } from './web-entry/WebEntryShell';
import './styles/global.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WebEntryShell />
  </React.StrictMode>
);
