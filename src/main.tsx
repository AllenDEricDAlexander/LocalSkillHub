import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono/latin-400.css'
import { App } from './app/App'
import './app/styles.css'
import './library/catalog.css'
import './library/local-editor.css'
import './library/resource-sheet.css'
import './library/resource-group.css'
import './assignments/assignments.css'
import './management/management.css'
import './usage/usage.css'

createRoot(document.getElementById('root')!).render(<App />)
