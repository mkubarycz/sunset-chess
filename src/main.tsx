import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { AuthSession } from './AuthSession'
import './index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App headerActions={<AuthSession />} />
  </StrictMode>,
)
