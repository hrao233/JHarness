import React from 'react';
import { createRoot } from 'react-dom/client';
import { TaskRecovery } from '../../apps/ui/src/Composer.jsx';

createRoot(document.getElementById('root')).render(<TaskRecovery
  task={{ turnId: 'turn', status: 'interrupted', uncertain: true, approvals: [], leaseSeconds: 0,
    uncertainCalls: [{ id: 'call-a', name: 'run_command' }, { id: 'call-b', name: 'edit_file' }] }}
  blocked={false} resume={(answers, outcomes) => { window.recoveryResult = { answers, outcomes }; }}
  cancel={() => {}}/>);
