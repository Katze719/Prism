import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { initializeTheme } from './theme.ts';
import './themes.css';
import './styles.css';
import './planning.css';

initializeTheme();
createRoot(document.getElementById('root')!).render(<App />);
