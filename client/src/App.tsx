import { HomePage } from './components/landing/HomePage.js';
import { openApp } from './components/landing/app-target.js';

export function App() {
  return <HomePage onEnterApp={openApp} />;
}
