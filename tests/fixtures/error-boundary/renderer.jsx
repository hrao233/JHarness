import React from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '../../../apps/ui/src/ErrorBoundary.jsx';
import '../../../apps/ui/src/style.css';

window.failRendering = false;
window.renderAttempts = 0;
function Content() {
  window.renderAttempts++;
  if (window.failRendering) throw new Error('fixture render failure');
  return <p id="healthy">Healthy content</p>;
}
const root = createRoot(document.getElementById('root'));
window.renderFixture = () => root.render(<ErrorBoundary><Content/></ErrorBoundary>);
window.renderFixture();
