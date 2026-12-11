import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

// No StrictMode: its dev double-effect would run the opening patrol twice
// and duplicate decision-log entries.
createRoot(document.getElementById('root')!).render(<App />);
