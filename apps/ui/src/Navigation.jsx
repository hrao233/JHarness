import React, { useRef } from 'react';
import { BookOpen, Brain, CalendarClock, Database, Ellipsis, GitBranch, ListChecks, Puzzle, Search, SquareTerminal } from 'lucide-react';
import { titles } from './panels/navigation-meta.js';
import { chinese } from './locale.js';
export { inspectorTools } from './panels/navigation-meta.js';
export { NavigationPanel } from './panels/NavigationPanel.jsx';
export { CommitMessage } from './panels/CommitMessage.jsx';

const englishNav = {
  search: 'Search chats', library: 'Library', tasks: 'Task center', memory: 'Project memory',
  plugins: 'Skills and plugins', automations: 'Automations', processes: 'Background processes',
  worktrees: 'Worktrees', maintenance: 'Data and maintenance'
};

export function Navigation({ openPanel, project, t = chinese }) {
  const more = useRef(null);
  function entry(id, Icon, disabled = false) {
    const title = t(titles[id], englishNav[id]);
    return <button type="button" className="side-action" title={title} disabled={disabled}
      onClick={() => { more.current.open = false; openPanel(id); }}>
      <Icon size={17}/>{title}
    </button>;
  }
  return <nav className="workspace-nav" aria-label={t('工作台导航', 'Workspace navigation')}>
    {entry('search', Search)}
    {entry('library', BookOpen)}
    {entry('tasks', ListChecks)}
    <details ref={more} className="tool-list">
      <summary className="side-action"><Ellipsis size={17}/>{t('更多工具', 'More tools')}</summary>
      {entry('memory', Brain, !project)}
      {entry('plugins', Puzzle)}
      {entry('automations', CalendarClock, !project)}
      {entry('processes', SquareTerminal, !project)}
      {entry('worktrees', GitBranch, !project)}
      {entry('maintenance', Database)}
    </details>
  </nav>;
}
