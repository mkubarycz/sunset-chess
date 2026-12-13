import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { AuthSession } from './AuthSession'
import './index.css'

export function Dashboard() {
  const [canReviewAccess, setCanReviewAccess] = useState(false)
  const [canWrite, setCanWrite] = useState(false)
  return (
    <App
      canReviewAccess={canReviewAccess}
      canWrite={canWrite}
      headerActions={<AuthSession onCanReviewAccessChange={setCanReviewAccess} onCanWriteChange={setCanWrite} />}
    />
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
)
