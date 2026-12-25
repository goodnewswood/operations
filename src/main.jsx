import '@fontsource-variable/nunito'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { sb } from './storage'
import LoginGate from './LoginGate.jsx'
import './index.css'
import App from './App.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <LoginGate sb={sb} appName="GNWS Ops">
      <App />
    </LoginGate>
  </StrictMode>,
)
