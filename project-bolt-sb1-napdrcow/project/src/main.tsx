import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { PwaInstallProvider } from './lib/pwa-install.tsx';

try {
  document.documentElement.classList.toggle("theme-black", localStorage.getItem("mailharvest-theme") === "black");
} catch (error) {
  console.warn("Could not restore the saved theme before startup.", error);
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PwaInstallProvider>
      <App />
    </PwaInstallProvider>
  </StrictMode>
);
