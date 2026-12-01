import React, { useRef } from 'react';
import { BookOpen, Brain, CalendarClock, Database, Ellipsis, GitBranch, ListChecks, Puzzle, Search, SquareTerminal } from 'lucide-react';
import { titles } from './panels/navigation-meta.js';
export { inspectorTools } from './panels/navigation-meta.js';
export { NavigationPanel } from './panels/NavigationPanel.jsx';
export { CommitMessage } from './panels/CommitMessage.jsx';

export function Navigation({ openPanel, project }) {
  const more = useRef(null);
  function entry(id, Icon, disabled = false) {
    return <button type="button" className="side-action" title={titles[id]} disabled={disabled}
      onClick={() => { more.current.open = false; openPanel(id); }}>
      <Icon size={17}/>{titles[id]}
    </button>;
  }
  return <nav className="workspace-nav" aria-label="工作台导航">
    {entry('search', Search)}
    {entry('library', BookOpen)}
    {entry('tasks', ListChecks)}
    <details ref={more} className="tool-list">
      <summary className="side-action"><Ellipsis size={17}/>更多工具</summary>
      {entry('memory', Brain, !project)}
      {entry('plugins', Puzzle)}
      {entry('automations', CalendarClock, !project)}
      {entry('processes', SquareTerminal, !project)}
      {entry('worktrees', GitBranch, !project)}
      {entry('maintenance', Database)}
    </details>
  </nav>;
}
