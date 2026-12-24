import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerBuiltins } from '@panodash/connectors';
import { registerBuiltinWidgets } from '@panodash/ui/widgets';
import { App } from './App';
import '../styles/global.css';

registerBuiltins();
registerBuiltinWidgets();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
