// First, so that its requests go out before the rest of the app is evaluated.
import '@/startup'
import React from 'react'
import ReactDOM from 'react-dom/client'

import App from '@/App'
import '@/index.css'

// Initialize i18n
import { i18nReady, TextsNotLoaded } from '@/modules/i18n'
import { registerMintcliWebMcp } from '@/modules/chatgpt-dots'

// Register WebMCP Site Tools when running inside a modelContext-capable browser (e.g. ChatGPT Dots)
registerMintcliWebMcp()

// React Scan is a render-diagnostics overlay, and an expensive one: measured on
// this app it roughly halves the dev frame rate, adds ~14 MB of heap and injects
// a few thousand DOM nodes of its own. Load it dynamically only in dev when
// explicitly enabled (`localStorage.setItem('react-scan', 'on')` and reload) so
// production builds never bundle it.
if (import.meta.env.DEV && localStorage.getItem('react-scan') === 'on') {
  void import('react-scan').then(({ scan }) => scan({ enabled: true }))
}

// Register service worker for PWA + Web Push support
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(err => {
    console.warn('Service worker registration failed:', err);
  });
}

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Unable to mount the app: #root is missing from the document')
}

const root = ReactDOM.createRoot(rootElement)
void i18nReady.then(
  () => root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  ),
  (error: unknown) => {
    console.error('No language could be loaded:', error)
    root.render(<TextsNotLoaded />)
  },
)
