// Renderer entry: mounts the React app into index.html.
import { createRoot } from 'react-dom/client';
import { App } from './renderer/App';
import './index.css';

createRoot(document.getElementById('root')!).render(<App />);
