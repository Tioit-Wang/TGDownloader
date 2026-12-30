import {useId} from 'react';
import './SaveCopyOption.css';

export type SaveCopyOptionProps = {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** 禁用时显示的具体原因；不传则只禁用。 */
  disabledHint?: string;
  /** 提交成功后的复位说明（role=status）。 */
  notice?: string;
};

/**
 * 「另存一份」单次手动选项（Q76 / T5d）。
 * 只随本次手动入队（download_preview / enqueue_group 的 saveCopy）提交，
 * 不改全局或群去重策略；由父级在成功或重开后复位为未勾选。
 */
export default function SaveCopyOption({checked, onChange, disabled = false, disabledHint = '', notice = ''}: SaveCopyOptionProps) {
  const hintId = useId();
  const stateText = disabled && disabledHint ? disabledHint : checked ? '已开启 · 提交成功后自动复位' : '';
  return <div className="save-copy-option" data-checked={checked ? 'true' : 'false'} data-disabled={disabled ? 'true' : 'false'}>
    <label className="save-copy-label" title={disabled && disabledHint ? disabledHint : undefined}>
      <input
        type="checkbox"
        className="save-copy-check"
        checked={checked}
        disabled={disabled}
        aria-describedby={hintId}
        onChange={event => onChange(event.target.checked)}
      />
      <span className="save-copy-text">
        <span className="save-copy-head">
          <span className="save-copy-title">另存一份</span>
          <span className="save-copy-badge">仅本次手动下载</span>
          {stateText && <span className="save-copy-state">{stateText}</span>}
        </span>
        <span className="save-copy-hint" id={hintId}>
          即使已有内容相同的文件，也保留独立副本；只作用于本次手动入队，不修改全局或群的去重策略，提交成功或重开后自动复位。
        </span>
      </span>
    </label>
    {notice && <span className="save-copy-notice" role="status">{notice}</span>}
  </div>;
}
