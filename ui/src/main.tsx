import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './styles.css';

const start = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

// The website's demo (vite --mode demo): recorded sample data instead of a server. Not in the normal build.
if (import.meta.env.MODE === 'demo') void import('./demo.ts').then((demo) => (demo.install(), start()));
else start();
