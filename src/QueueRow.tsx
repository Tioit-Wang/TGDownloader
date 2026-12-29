import type {ReactNode} from 'react';
import {formatBytes, stateClassOf, stateLabelOf} from './queue';

type Props = {
  id: number;
  state: string;
  bytes?: number;
  attempt?: number;
  selected?: boolean;
  checkbox?: ReactNode;
  headStart?: ReactNode;
  headEnd?: ReactNode;
  path?: string;
  children?: ReactNode;
  actions?: ReactNode;
};

/** 桌面与浏览器共用的队列行：编号、状态徽标、尝试次数和字节数保持同一套标记与样式。 */
export default function QueueRow({id, state, bytes, attempt = 0, selected = false, checkbox, headStart, headEnd, path, children, actions}: Props) {
  const stateClass = stateClassOf(state);
  const label = stateLabelOf(state);
  return <li className={`queue-row queue-row-${stateClass}${checkbox ? '' : ' queue-row-single'}${selected ? ' is-selected' : ''}`}>
    {checkbox}
    <div className="queue-main">
      <div className="queue-row-head">
        <span className="queue-id">#{id}</span>
        {headStart}
        <span className={`queue-state queue-state-${stateClass}`}>{label}</span>
        {attempt > 0 && <span className="queue-attempt">已尝试 {attempt} 次</span>}
        {headEnd}
      </div>
      {path !== undefined && <p className="queue-path" title={path}>{path}</p>}
      {typeof bytes === 'number' && <p className="queue-meta">
        <span title={`${bytes.toLocaleString()} 字节`}>{formatBytes(bytes)}</span>
        <span>{bytes.toLocaleString()} 字节</span>
      </p>}
      {children}
      {actions && <div className="queue-run queue-row-actions">{actions}</div>}
    </div>
  </li>;
}
