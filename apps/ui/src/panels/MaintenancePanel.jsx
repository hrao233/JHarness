import React from 'react';
import { CircleCheck, Download, Database, RefreshCw, RotateCcw } from 'lucide-react';

export default function MaintenancePanel({ panel, projects, api, formatBytes, result, error, setRevision, context, maintenanceStatus, backupPreview, setBackupPreview, backupCreated, maintenanceBusy, createBackup, inspectBackup, restoreBackup }) {
  return <>
    {panel === 'maintenance' && <>
      <div className="review-head"><span>本地数据与恢复</span>
        <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>
          <RefreshCw size={15}/>刷新
        </button>
      </div>
      {!maintenanceStatus && !error && <p className="muted">正在读取数据状态…</p>}
      {maintenanceStatus && <section className="maintenance-status">
        <code>{maintenanceStatus.path}</code>
        <div className="context-metrics">
          <span><b>{maintenanceStatus.projects}</b>个项目</span>
          <span><b>{maintenanceStatus.sessions}</b>个会话</span>
          <span><b>{maintenanceStatus.files}</b>个文件</span>
          <span><b>{formatBytes(maintenanceStatus.bytes)}</b>数据量</span>
        </div>
        <div className="maintenance-actions">
          <button type="button" className="secondary" onClick={() => api.openDataDirectory()}>
            <Database size={15}/>打开数据目录
          </button>
          <button type="button" className="secondary" disabled={!!maintenanceBusy}
            onClick={createBackup}><Download size={15}/>创建备份</button>
          <button type="button" className="secondary" disabled={!!maintenanceBusy}
            onClick={inspectBackup}><RotateCcw size={15}/>检查备份</button>
        </div>
      </section>}
      {backupCreated && <section className="maintenance-result" role="status">
        <CircleCheck size={17}/>
        <span><strong>{backupCreated.restored ? '恢复完成' : '备份已创建'}</strong>
          <small>{backupCreated.path || '正在重启 JHarness…'}</small></span>
      </section>}
      {backupPreview && <section className="maintenance-preview">
        <div className="report-section-head"><strong>备份预检</strong>
          <small>{new Date(backupPreview.createdAt).toLocaleString()}</small></div>
        <code>{backupPreview.path}</code>
        <div className="context-metrics">
          <span><b>{backupPreview.files}</b>个文件</span>
          <span><b>{formatBytes(backupPreview.bytes)}</b>大小</span>
          <span><b>{backupPreview.entries.length}</b>个数据项</span>
        </div>
        <p className="muted">已校验清单和全部文件哈希。恢复前会再创建一份当前数据快照。</p>
        <div className="change-set-actions">
          <button type="button" className="secondary"
            onClick={() => setBackupPreview(null)}>取消</button>
          <button type="button" className="primary" disabled={!!maintenanceBusy}
            onClick={restoreBackup}>恢复并重启</button>
        </div>
      </section>}
    </>}
  </>;
}
