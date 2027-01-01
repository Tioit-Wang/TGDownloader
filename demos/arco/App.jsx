import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  Empty,
  Input,
  Modal,
  Progress,
  Radio,
  Tag,
  Tooltip,
} from '@arco-design/web-react';
import {
  IconApps,
  IconCheck,
  IconCheckSquare,
  IconDashboard,
  IconDownload,
  IconEye,
  IconFolder,
  IconPause,
  IconPlayArrow,
  IconPlus,
  IconSearch,
  IconSend,
  IconSwap,
  IconUnorderedList,
  IconVideoCamera,
} from '@arco-design/web-react/icon';
import '@arco-design/web-react/dist/css/arco.css';
import { useDemo } from '../shared';
import './style.css';

const SPEED_DOWN = '12.6 MB/s';
const SPEED_UP = '320 KB/s';

const STATUS_TONE = {
  未下载: 'idle',
  下载中: 'downloading',
  已暂停: 'paused',
  已完成: 'done',
};

const clampPercent = value => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));

const progressStatus = status => {
  if (status === '已完成') return 'success';
  if (status === '已暂停') return 'warning';
  return 'normal';
};

/** 16:9 local cover with a graceful fallback when the file is missing. */
function Cover({ row, alt = '', className = '' }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [row.cover]);

  if (!row.cover || failed) {
    return (
      <span className={`ta-cover-fallback ${className}`}>
        <IconVideoCamera aria-hidden="true" />
        <span className="ta-cover-fallback-text">封面不可用</span>
      </span>
    );
  }
  return (
    <img
      className={`ta-cover-img ${className}`}
      src={row.cover}
      alt={alt}
      loading="lazy"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

/**
 * Status label built on Arco Tag.
 * mode="cover" sits on the photo with a dark scrim; the default is an inline tag.
 */
function StatusTag({ row, mode = 'inline', withPercent = true }) {
  const tone = STATUS_TONE[row.status] || 'idle';
  const label =
    withPercent && row.status === '下载中' ? `下载中 ${clampPercent(row.progress)}%` : row.status;

  if (mode === 'cover') {
    return (
      <Tag className={`ta-cover-tag ta-cover-tag--${tone}`} size="small" bordered={false}>
        <i className="ta-tagdot" aria-hidden="true" />
        {label}
      </Tag>
    );
  }
  if (tone === 'idle') return <span className="ta-idle">未下载</span>;

  const color = tone === 'paused' ? 'orange' : tone === 'done' ? 'green' : 'arcoblue';
  return (
    <Tag className={`ta-tag ta-tag--${tone}`} color={color} size="small" bordered={false}>
      <i className="ta-tagdot" aria-hidden="true" />
      {label}
    </Tag>
  );
}

export default function App({ dark = false }) {
  const {
    page, setPage,
    groups, group, setGroup,
    query, setQuery,
    view, setView,
    rows,
    selected, toggle, selectAll, invert, enqueue, pause,
    preview, setPreview,
  } = useDemo();

  /* Arco dark mode is driven by body[arco-theme]; restore on unmount/theme switch. */
  useLayoutEffect(() => {
    const body = document.body;
    const root = document.documentElement;
    const prevTheme = body.getAttribute('arco-theme');
    const prevScheme = root.style.colorScheme;
    if (dark) body.setAttribute('arco-theme', 'dark');
    else body.removeAttribute('arco-theme');
    root.style.colorScheme = dark ? 'dark' : 'light';
    return () => {
      if (prevTheme === null) body.removeAttribute('arco-theme');
      else body.setAttribute('arco-theme', prevTheme);
      root.style.colorScheme = prevScheme;
    };
  }, [dark]);

  const isBench = page === '工作台';
  const queueRows = useMemo(() => rows.filter(row => row.status !== '未下载'), [rows]);
  const selectable = useMemo(() => rows.filter(row => row.status === '未下载'), [rows]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const selectedCount = selected.length;
  const allSelected = selectable.length > 0 && selectable.every(row => selectedSet.has(row.id));
  const counts = useMemo(
    () => ({
      downloading: queueRows.filter(row => row.status === '下载中').length,
      paused: queueRows.filter(row => row.status === '已暂停').length,
      done: queueRows.filter(row => row.status === '已完成').length,
    }),
    [queueRows],
  );

  /* Keep the last preview around so the modal doesn't go blank while closing. */
  const lastPreview = useRef(null);
  if (preview) lastPreview.current = preview;
  const previewSource = preview || lastPreview.current;
  const previewRow = previewSource
    ? rows.find(row => row.id === previewSource.id) || previewSource
    : null;
  const previewOpen = preview !== null;

  /* Return keyboard focus to the element that opened the preview. */
  const returnFocus = useRef(null);
  const wasPreviewOpen = useRef(false);
  const openPreview = row => {
    const active = document.activeElement;
    if (active && active !== document.body) returnFocus.current = active;
    setPreview(row);
  };
  useEffect(() => {
    if (previewOpen) {
      wasPreviewOpen.current = true;
      return undefined;
    }
    if (!wasPreviewOpen.current) return undefined;
    wasPreviewOpen.current = false;
    const target = returnFocus.current;
    returnFocus.current = null;
    if (!target || !document.contains(target)) return undefined;
    /* Wait for the modal exit animation (400ms) to release its focus lock. */
    const timer = setTimeout(() => {
      if (!document.querySelector('.ta-modal')) target.focus({ preventScroll: true });
    }, 430);
    return () => clearTimeout(timer);
  }, [previewOpen]);

  const trimmedQuery = query.trim();
  const hasFilter = trimmedQuery !== '' || group !== groups[0];
  const countLabel = isBench ? `${rows.length} 个文件` : `${queueRows.length} 个任务`;

  const clearFilters = () => {
    setQuery('');
    setGroup(groups[0]);
  };

  return (
    <div className="tg-arco" data-demo="arco" data-dark={dark ? 'true' : 'false'}>
      <aside className="ta-side" aria-label="侧栏">
        <div className="ta-brand">
          <span className="ta-logo" aria-hidden="true">
            <IconSend />
          </span>
          <span className="ta-brand-text">
            <span className="ta-brand-name">TG Downloader</span>
            <span className="ta-brand-sub">桌面工作台</span>
          </span>
        </div>

        <nav className="ta-nav" aria-label="主导航">
          <button
            type="button"
            className="ta-navitem"
            aria-current={isBench ? 'page' : undefined}
            onClick={() => setPage('工作台')}
          >
            <IconDashboard aria-hidden="true" />
            <span>工作台</span>
          </button>
          <button
            type="button"
            className="ta-navitem"
            aria-current={!isBench ? 'page' : undefined}
            onClick={() => setPage('下载队列')}
          >
            <IconDownload aria-hidden="true" />
            <span>下载队列</span>
          </button>
        </nav>

        <div className="ta-groups">
          <div className="ta-section-title" id="ta-groups-title">
            群组
          </div>
          <div className="ta-grouplist" role="group" aria-labelledby="ta-groups-title">
            {groups.map(name => (
              <button
                key={name}
                type="button"
                className="ta-groupitem"
                aria-pressed={name === group}
                title={name}
                onClick={() => setGroup(name)}
              >
                <IconFolder aria-hidden="true" />
                <span className="ta-groupname">{name}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="ta-speed" role="group" aria-label="传输速度">
          <div className="ta-speed-head">
            <span>传输速度</span>
            <span className="ta-demo-badge">演示</span>
          </div>
          <div className="ta-speed-row">
            <span className="ta-speed-val">
              <span className="ta-arrow ta-arrow--down" aria-hidden="true">
                ↓
              </span>
              {' '}
              {SPEED_DOWN}
            </span>
          </div>
          <div className="ta-speed-row">
            <span className="ta-speed-val">
              <span className="ta-arrow ta-arrow--up" aria-hidden="true">
                ↑
              </span>
              {' '}
              {SPEED_UP}
            </span>
          </div>
        </div>
      </aside>

      <main className="ta-main">
        <div className="ta-pane">
          <div className="ta-top">
            <header className="ta-head">
              <div className="ta-title">
                <h1>{isBench ? '工作台' : '下载队列'}</h1>
                <span className="ta-count" aria-live="polite">
                  {countLabel}
                </span>
              </div>

              <div className="ta-tools">
                <Input
                  className="ta-search"
                  prefix={<IconSearch aria-hidden="true" />}
                  allowClear
                  placeholder="搜索文件名"
                  aria-label="搜索文件名"
                  value={query}
                  onChange={value => setQuery(value)}
                />
                {isBench && (
                  <Radio.Group
                    type="button"
                    className="ta-view"
                    value={view}
                    onChange={value => setView(value)}
                    aria-label="视图切换"
                  >
                    <Radio value="网格">
                      <IconApps aria-hidden="true" />
                      <span>网格</span>
                    </Radio>
                    <Radio value="列表">
                      <IconUnorderedList aria-hidden="true" />
                      <span>列表</span>
                    </Radio>
                  </Radio.Group>
                )}
              </div>
            </header>

            {isBench ? (
              <div className="ta-bar" role="toolbar" aria-label="选择与下载">
                <div className="ta-bar-lead">
                  <span className="ta-scope" title={`当前群组：${group}`}>
                    <IconFolder aria-hidden="true" />
                    <span className="ta-scope-name">{group}</span>
                  </span>
                  <span
                    className={`ta-selnote${selectedCount > 0 ? ' is-active' : ''}`}
                    aria-live="polite"
                  >
                    {selectedCount > 0 ? (
                      <>
                        已选 <b>{selectedCount}</b> 项
                      </>
                    ) : (
                      <>
                        可下载 <b>{selectable.length}</b> 项
                      </>
                    )}
                  </span>
                </div>

                <div className="ta-actions">
                  <Button
                    icon={<IconCheckSquare />}
                    disabled={selectable.length === 0}
                    onClick={() => selectAll()}
                  >
                    {allSelected ? '取消全选' : '全选'}
                  </Button>
                  <Button
                    icon={<IconSwap />}
                    disabled={selectable.length === 0}
                    onClick={() => invert()}
                  >
                    反选
                  </Button>
                  <Tooltip
                    content={
                      selectedCount > 0
                        ? `将已选的 ${selectedCount} 个文件加入下载队列`
                        : '请先勾选要下载的文件'
                    }
                  >
                    <span className="ta-tipwrap">
                      <Button
                        type="primary"
                        icon={<IconDownload />}
                        disabled={selectedCount === 0}
                        onClick={() => enqueue()}
                      >
                        下载所选
                        {selectedCount > 0 && <span className="ta-btn-count">{selectedCount}</span>}
                      </Button>
                    </span>
                  </Tooltip>
                </div>
              </div>
            ) : (
              <div className="ta-bar ta-bar-queue">
                <div className="ta-bar-lead">
                  <span className="ta-stat ta-stat--down">
                    <i aria-hidden="true" />
                    下载中 <b>{counts.downloading}</b>
                  </span>
                  <span className="ta-stat ta-stat--paused">
                    <i aria-hidden="true" />
                    已暂停 <b>{counts.paused}</b>
                  </span>
                  <span className="ta-stat ta-stat--done">
                    <i aria-hidden="true" />
                    已完成 <b>{counts.done}</b>
                  </span>
                </div>
                <span className="ta-demo-note">进度为演示数据</span>
              </div>
            )}
          </div>

          <div className="ta-scroll">
            <div className="ta-scroll-inner">
              {isBench && rows.length > 0 && view === '网格' && (
                <ul className="ta-grid" key={`grid-${group}`} aria-label="媒体文件">
                  {rows.map((row, index) => {
                    const selectedRow = selectedSet.has(row.id);
                    const pct = clampPercent(row.progress);
                    const tone = STATUS_TONE[row.status] || 'idle';
                    return (
                      <li key={row.id}>
                        <article
                          className="ta-card"
                          data-media={row.id}
                          data-selected={selectedRow ? 'true' : 'false'}
                          style={{ '--i': Math.min(index, 9) }}
                        >
                          <div className="ta-cover">
                            <Cover row={row} />
                            <button
                              type="button"
                              className="ta-cover-btn"
                              aria-label={`查看大图：${row.title}`}
                              onClick={() => openPreview(row)}
                            />
                            <span className="ta-duration">{row.duration}</span>
                            {row.status === '未下载' ? (
                              <span className="ta-check">
                                <Checkbox
                                  checked={selectedRow}
                                  aria-label={`选择 ${row.title}`}
                                  onChange={() => toggle(row.id)}
                                />
                              </span>
                            ) : (
                              <StatusTag row={row} mode="cover" />
                            )}
                            {row.status !== '未下载' && (
                              <span className="ta-cover-progress" aria-hidden="true">
                                <i
                                  className={`ta-cover-progress-bar ta-cover-progress-bar--${tone}`}
                                  style={{ width: `${pct}%` }}
                                />
                              </span>
                            )}
                          </div>
                          <div className="ta-card-body">
                            <div className="ta-card-title" title={row.title}>
                              {row.title}
                            </div>
                            <div className="ta-card-meta">
                              <span className="ta-size">{row.size}</span>
                              <span className="ta-meta-sep" aria-hidden="true">
                                ·
                              </span>
                              <span className="ta-source" title={row.group}>
                                <IconFolder aria-hidden="true" />
                                <span>{row.group}</span>
                              </span>
                            </div>
                          </div>
                        </article>
                      </li>
                    );
                  })}
                </ul>
              )}

              {isBench && rows.length > 0 && view === '列表' && (
                <div className="ta-list" role="list" aria-label="媒体文件列表" key={`list-${group}`}>
                  <div className="ta-list-head" aria-hidden="true">
                    <span className="ta-lc ta-lc-check" />
                    <span className="ta-lc ta-lc-file">文件</span>
                    <span className="ta-lc ta-lc-dur">时长</span>
                    <span className="ta-lc ta-lc-size">大小</span>
                    <span className="ta-lc ta-lc-src">来源</span>
                    <span className="ta-lc ta-lc-status">状态</span>
                  </div>
                  {rows.map((row, index) => {
                    const selectedRow = selectedSet.has(row.id);
                    const pct = clampPercent(row.progress);
                    return (
                      <div
                        key={row.id}
                        className="ta-row"
                        role="listitem"
                        data-media={row.id}
                        data-selected={selectedRow ? 'true' : 'false'}
                        style={{ '--i': Math.min(index, 9) }}
                      >
                        <div className="ta-lc ta-lc-check">
                          {row.status === '未下载' && (
                            <Checkbox
                              checked={selectedRow}
                              aria-label={`选择 ${row.title}`}
                              onChange={() => toggle(row.id)}
                            />
                          )}
                        </div>
                        <div className="ta-lc ta-lc-file">
                          <button
                            type="button"
                            className="ta-thumb"
                            aria-label={`查看大图：${row.title}`}
                            onClick={() => openPreview(row)}
                          >
                            <Cover row={row} />
                            {row.status !== '未下载' && row.status !== '已完成' && (
                              <span className="ta-thumb-progress" aria-hidden="true">
                                <i style={{ width: `${pct}%` }} />
                              </span>
                            )}
                          </button>
                          <div className="ta-row-text">
                            <span className="ta-row-title" title={row.title}>
                              {row.title}
                            </span>
                            <span className="ta-row-sub">
                              {row.duration} · {row.size} · {row.group}
                            </span>
                          </div>
                        </div>
                        <span className="ta-lc ta-lc-dur ta-num">{row.duration}</span>
                        <span className="ta-lc ta-lc-size ta-num">{row.size}</span>
                        <span className="ta-lc ta-lc-src" title={row.group}>
                          <IconFolder aria-hidden="true" />
                          <span>{row.group}</span>
                        </span>
                        <span className="ta-lc ta-lc-status">
                          <StatusTag row={row} />
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              {isBench && rows.length === 0 && (
                <div className="ta-empty">
                  <Empty
                    description={
                      <span className="ta-empty-title">
                        {trimmedQuery
                          ? `未找到与“${trimmedQuery}”匹配的文件`
                          : `“${group}”群组暂无文件`}
                      </span>
                    }
                  />
                  <p className="ta-empty-hint">可以更换关键词，或切换到其他群组查看。</p>
                  {hasFilter && (
                    <div className="ta-empty-action">
                      <Button onClick={clearFilters}>清空筛选</Button>
                    </div>
                  )}
                </div>
              )}

              {!isBench && queueRows.length > 0 && (
                <ul className="ta-queue" aria-label="下载任务">
                  {queueRows.map((row, index) => {
                    const pct = clampPercent(row.progress);
                    return (
                      <li key={row.id}>
                        <article
                          className="ta-task"
                          data-media={row.id}
                          data-status={row.status}
                          style={{ '--i': Math.min(index, 9) }}
                        >
                          <button
                            type="button"
                            className="ta-thumb ta-task-thumb"
                            aria-label={`查看详情：${row.title}`}
                            onClick={() => openPreview(row)}
                          >
                            <Cover row={row} />
                          </button>

                          <div className="ta-task-main">
                            <div className="ta-task-top">
                              <span className="ta-task-title" title={row.title}>
                                {row.title}
                              </span>
                              <StatusTag row={row} withPercent={false} />
                            </div>
                            <div className="ta-task-meta">
                              <span className="ta-task-group">
                                <IconFolder aria-hidden="true" />
                                <span className="ta-task-groupname">{row.group}</span>
                              </span>
                              <span className="ta-meta-sep" aria-hidden="true">
                                ·
                              </span>
                              <span>{row.size}</span>
                              <span className="ta-meta-sep" aria-hidden="true">
                                ·
                              </span>
                              <span>{row.duration}</span>
                            </div>
                            <div className="ta-task-progress">
                              <div className="ta-task-bar">
                                <Progress
                                  percent={pct}
                                  showText={false}
                                  size="small"
                                  strokeWidth={6}
                                  status={progressStatus(row.status)}
                                />
                              </div>
                              <span className="ta-task-pct ta-num">{pct}%</span>
                            </div>
                          </div>

                          <div className="ta-task-op">
                            {row.status === '下载中' && (
                              <Button size="small" icon={<IconPause />} onClick={() => pause(row.id)}>
                                暂停
                              </Button>
                            )}
                            {row.status === '已暂停' && (
                              <Button
                                size="small"
                                type="primary"
                                icon={<IconPlayArrow />}
                                onClick={() => pause(row.id)}
                              >
                                继续
                              </Button>
                            )}
                            {row.status === '已完成' && (
                              <Button size="small" icon={<IconEye />} onClick={() => openPreview(row)}>
                                查看
                              </Button>
                            )}
                          </div>
                        </article>
                      </li>
                    );
                  })}
                </ul>
              )}

              {!isBench && queueRows.length === 0 && (
                <div className="ta-empty">
                  <Empty
                    description={
                      <span className="ta-empty-title">
                        {trimmedQuery ? `未找到与“${trimmedQuery}”匹配的任务` : '暂无下载任务'}
                      </span>
                    }
                  />
                  <p className="ta-empty-hint">
                    {trimmedQuery
                      ? '可以更换关键词后重试。'
                      : '在工作台勾选文件后，点击“下载所选”即可加入队列。'}
                  </p>
                  <div className="ta-empty-action">
                    {trimmedQuery ? (
                      <Button onClick={() => setQuery('')}>清空搜索</Button>
                    ) : (
                      <Button type="primary" onClick={() => setPage('工作台')}>
                        前往工作台
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </main>

      <Modal
        className="ta-modal"
        visible={previewOpen}
        onCancel={() => setPreview(null)}
        title={
          previewRow ? (
            <span className="ta-modal-title" title={previewRow.title}>
              {previewRow.title}
            </span>
          ) : null
        }
        footer={null}
        alignCenter
        unmountOnExit
        escToExit
        maskClosable
        autoFocus
        focusLock
        style={{ width: 'min(740px, calc(100vw - 24px), max(360px, calc((100dvh - 268px) * 16 / 9 + 40px)))' }}
      >
        {previewRow && (
          <PreviewDetail
            row={previewRow}
            isSelected={selectedSet.has(previewRow.id)}
            onToggle={toggle}
            onPause={pause}
            onClose={() => setPreview(null)}
          />
        )}
      </Modal>
    </div>
  );
}

function PreviewDetail({ row, isSelected, onToggle, onPause, onClose }) {
  const pct = clampPercent(row.progress);
  const isIdle = row.status === '未下载';

  return (
    <div className="ta-detail">
      <div className="ta-detail-media">
        <Cover row={row} alt={`${row.title} 封面`} />
      </div>

      <dl className="ta-facts">
        <div className="ta-fact">
          <dt>时长</dt>
          <dd className="ta-num">{row.duration}</dd>
        </div>
        <div className="ta-fact">
          <dt>大小</dt>
          <dd className="ta-num">{row.size}</dd>
        </div>
        <div className="ta-fact ta-fact--src">
          <dt>来源群组</dt>
          <dd title={row.group}>
            <IconFolder aria-hidden="true" />
            <span className="ta-fact-text">{row.group}</span>
          </dd>
        </div>
        <div className="ta-fact">
          <dt>状态</dt>
          <dd>
            <StatusTag row={row} withPercent={false} />
          </dd>
        </div>
      </dl>

      {isIdle ? (
        <p className="ta-detail-note">该文件尚未下载，可在工作台勾选后加入下载队列。</p>
      ) : (
        <div className="ta-detail-progress">
          <div className="ta-detail-progress-head">
            <span>
              {row.status === '已完成'
                ? '下载完成'
                : row.status === '已暂停'
                  ? '已暂停，当前进度保留'
                  : '正在下载'}
            </span>
            <b className="ta-num">{pct}%</b>
          </div>
          <Progress
            percent={pct}
            showText={false}
            size="small"
            strokeWidth={8}
            status={progressStatus(row.status)}
          />
        </div>
      )}

      <div className="ta-detail-foot">
        <Button onClick={onClose}>关闭</Button>
        {isIdle && (
          <Button
            type={isSelected ? 'default' : 'primary'}
            icon={isSelected ? <IconCheck /> : <IconPlus />}
            onClick={() => onToggle(row.id)}
          >
            {isSelected ? '取消选择' : '选择此文件'}
          </Button>
        )}
        {row.status === '下载中' && (
          <Button icon={<IconPause />} onClick={() => onPause(row.id)}>
            暂停下载
          </Button>
        )}
        {row.status === '已暂停' && (
          <Button type="primary" icon={<IconPlayArrow />} onClick={() => onPause(row.id)}>
            继续下载
          </Button>
        )}
      </div>
    </div>
  );
}
