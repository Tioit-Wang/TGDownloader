import { useEffect, useLayoutEffect, useState } from 'react';
import '@douyinfe/semi-ui/react19-adapter';
import '@douyinfe/semi-ui/dist/css/semi.min.css';
import './style.css';
import { Button, Checkbox, Empty, Input, Modal, Progress, Tag } from '@douyinfe/semi-ui';
import {
  IconClose,
  IconDownload,
  IconEyeOpened,
  IconFilter,
  IconGridView,
  IconHome,
  IconImage,
  IconListView,
  IconPause,
  IconPlay,
  IconSearch,
  IconSend,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { useDemo } from '../shared';

const STATUS_COLOR = { 未下载: 'grey', 下载中: 'blue', 已暂停: 'orange', 已完成: 'green' };
const PROGRESS_STROKE = {
  未下载: 'var(--semi-color-fill-2)',
  下载中: 'var(--semi-color-primary)',
  已暂停: 'var(--semi-color-warning)',
  已完成: 'var(--semi-color-success)',
};

function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function delayVar(index, step = 24) {
  return { '--tg-delay': `${Math.min(index, 6) * step}ms` };
}

function StatusTag({ status, variant = 'light', className = '' }) {
  return (
    <Tag
      size="small"
      type={variant}
      color={STATUS_COLOR[status] || 'grey'}
      className={className}
    >
      {status}
    </Tag>
  );
}

function Cover({ row, alt = '', eager = false }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [row.cover]);

  return (
    <span className={`tg-cover${failed ? ' is-failed' : ''}`}>
      {failed ? (
        <span className="tg-cover-fallback">
          <IconImage size="large" aria-hidden="true" />
          <span>封面不可用</span>
        </span>
      ) : (
        <img
          src={row.cover}
          alt={alt}
          loading={eager ? 'eager' : 'lazy'}
          draggable={false}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function MediaCard({ row, index, selected, onToggle, onPreview, dark }) {
  const selectable = row.status === '未下载';
  return (
    <article
      className="tg-card"
      data-media={row.id}
      data-status={row.status}
      data-selected={selected ? 'true' : 'false'}
      style={delayVar(index)}
    >
      <div className="tg-card-cover">
        <button
          type="button"
          className="tg-cover-btn"
          onClick={() => onPreview(row)}
          aria-label={`查看大图：${row.title}`}
          title="查看大图"
        >
          <Cover row={row} />
          <span className="tg-zoom-hint" aria-hidden="true">
            <IconEyeOpened size="small" />
            查看大图
          </span>
        </button>
        <span
          className="tg-check-chip"
          title={selectable ? '选择此文件' : '仅未下载的文件可勾选'}
        >
          <Checkbox
            checked={selected}
            disabled={!selectable}
            onChange={() => onToggle(row.id)}
            aria-label={`选择 ${row.title}`}
          />
        </span>
        {row.status !== '未下载' && (
          <StatusTag status={row.status} variant={dark ? 'light' : 'solid'} className="tg-cover-status" />
        )}
        <span className="tg-duration">{row.duration}</span>
      </div>
      <div className="tg-card-body">
        <button
          type="button"
          className="tg-title-btn tg-card-title"
          onClick={() => onPreview(row)}
          title={row.title}
        >
          {row.title}
        </button>
        <div className="tg-card-meta">
          <span className="tg-meta-size">{row.size}</span>
          <span className="tg-meta-sep" aria-hidden="true">·</span>
          <span className="tg-meta-group" title={`来源：${row.group}`}>{row.group}</span>
        </div>
      </div>
    </article>
  );
}

function MediaListRow({ row, index, selected, onToggle, onPreview }) {
  const selectable = row.status === '未下载';
  return (
    <article
      className="tg-list-row"
      data-media={row.id}
      data-status={row.status}
      data-selected={selected ? 'true' : 'false'}
      style={delayVar(index, 20)}
    >
      <div className="tg-col tg-col-check">
        <span
          className="tg-check-hit"
          title={selectable ? '选择此文件' : '仅未下载的文件可勾选'}
        >
          <Checkbox
            checked={selected}
            disabled={!selectable}
            onChange={() => onToggle(row.id)}
            aria-label={`选择 ${row.title}`}
          />
        </span>
      </div>
      <div className="tg-col tg-col-cover">
        <button
          type="button"
          className="tg-thumb-btn"
          onClick={() => onPreview(row)}
          aria-label={`查看大图：${row.title}`}
          title="查看大图"
        >
          <Cover row={row} />
          <span className="tg-thumb-zoom" aria-hidden="true">
            <IconEyeOpened size="extra-small" />
          </span>
        </button>
      </div>
      <div className="tg-col tg-col-title">
        <button
          type="button"
          className="tg-title-btn tg-list-title"
          onClick={() => onPreview(row)}
          title={row.title}
        >
          {row.title}
        </button>
        <div className="tg-list-meta">
          <span>{row.duration}</span>
          <span aria-hidden="true">·</span>
          <span>{row.size}</span>
          <span aria-hidden="true">·</span>
          <span className="tg-list-meta-group">{row.group}</span>
        </div>
      </div>
      <div className="tg-col tg-col-duration">{row.duration}</div>
      <div className="tg-col tg-col-size">{row.size}</div>
      <div className="tg-col tg-col-group" title={`来源：${row.group}`}>{row.group}</div>
      <div className="tg-col tg-col-status">
        <StatusTag status={row.status} />
      </div>
    </article>
  );
}

function QueueItem({ row, index, onPause, onPreview }) {
  const pct = clampPercent(row.progress);
  return (
    <article
      className="tg-queue-item"
      data-media={row.id}
      data-status={row.status}
      style={delayVar(index, 26)}
    >
      <button
        type="button"
        className="tg-queue-thumb"
        onClick={() => onPreview(row)}
        aria-label={`查看大图：${row.title}`}
        title="查看大图"
      >
        <Cover row={row} />
        <span className="tg-thumb-zoom" aria-hidden="true">
          <IconEyeOpened size="small" />
        </span>
      </button>
      <div className="tg-queue-body">
        <div className="tg-queue-head">
          <button
            type="button"
            className="tg-title-btn tg-queue-title"
            onClick={() => onPreview(row)}
            title={row.title}
          >
            {row.title}
          </button>
          <StatusTag status={row.status} />
        </div>
        <div className="tg-queue-meta">
          <span>{row.group}</span>
          <span aria-hidden="true">·</span>
          <span>{row.size}</span>
          <span aria-hidden="true">·</span>
          <span>{row.duration}</span>
        </div>
        <div className="tg-queue-progress">
          <div className="tg-progress-wrap">
            <Progress
              percent={pct}
              size="small"
              showInfo={false}
              stroke={PROGRESS_STROKE[row.status] || PROGRESS_STROKE.未下载}
              aria-label={`${row.title} 下载进度`}
              aria-valuetext={`${pct}%`}
            />
          </div>
          <span className="tg-percent">{pct}%</span>
        </div>
      </div>
      <div className="tg-queue-action">
        {row.status === '下载中' && (
          <Button
            theme="outline"
            type="tertiary"
            icon={<IconPause aria-hidden="true" />}
            onClick={() => onPause(row.id)}
            title={`暂停 ${row.title}`}
          >
            暂停
          </Button>
        )}
        {row.status === '已暂停' && (
          <Button
            theme="solid"
            type="primary"
            icon={<IconPlay aria-hidden="true" />}
            onClick={() => onPause(row.id)}
            title={`继续 ${row.title}`}
          >
            继续
          </Button>
        )}
        {row.status === '已完成' && (
          <span className="tg-queue-done" aria-hidden="true">
            <IconTickCircle size="large" />
          </span>
        )}
      </div>
    </article>
  );
}

function PreviewBody({ row }) {
  const pct = clampPercent(row.progress);
  return (
    <div className="tg-preview">
      <div className="tg-preview-cover">
        <Cover row={row} alt={`${row.title} 封面`} eager />
      </div>
      <div className="tg-preview-info">
        <h3 className="tg-preview-title">{row.title}</h3>
        <div className="tg-preview-tags">
          <StatusTag status={row.status} />
        </div>
        <dl className="tg-preview-grid">
          <div className="tg-preview-cell">
            <dt>时长</dt>
            <dd>{row.duration}</dd>
          </div>
          <div className="tg-preview-cell">
            <dt>大小</dt>
            <dd>{row.size}</dd>
          </div>
          <div className="tg-preview-cell">
            <dt>来源</dt>
            <dd title={row.group}>{row.group}</dd>
          </div>
          <div className="tg-preview-cell">
            <dt>进度</dt>
            <dd>{row.status === '未下载' ? '—' : `${pct}%`}</dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

function emptyState(page, query, group, setQuery, setGroup, setPage) {
  const keyword = query.trim();
  const inAllGroups = group === '全部群组';
  const isQueue = page === '下载队列';

  if (!keyword && inAllGroups) {
    if (isQueue) {
      return {
        title: '下载队列为空',
        description: '在工作台勾选未下载的文件，点击“下载所选”后，任务会出现在这里。',
        actionLabel: '前往工作台',
        onAction: () => setPage('工作台'),
      };
    }
    return {
      title: '暂无媒体文件',
      description: '当前没有可显示的媒体文件，请切换群组或稍后再试。',
    };
  }

  let scope = '';
  if (keyword && !inAllGroups) scope = `“${group}”群组中文件名包含“${keyword}”的`;
  else if (keyword) scope = `文件名包含“${keyword}”的`;
  else scope = `“${group}”群组中的`;

  const noun = isQueue ? '下载任务' : '文件';
  return {
    title: isQueue ? '没有找到匹配的任务' : '没有找到匹配的文件',
    description: `${isQueue ? '队列中' : ''}没有${scope}${noun}。`,
    actionLabel: keyword && !inAllGroups ? '清空筛选' : keyword ? '清空搜索' : '查看全部群组',
    onAction: () => {
      if (!inAllGroups) setGroup('全部群组');
      else setQuery('');
    },
  };
}

export default function App({ dark }) {
  const {
    page, setPage,
    groups, group, setGroup,
    query, setQuery,
    view, setView,
    rows, selected,
    toggle, selectAll, invert, enqueue, pause,
    preview, setPreview,
  } = useDemo();

  const [shownPreview, setShownPreview] = useState(null);

  useLayoutEffect(() => {
    const body = document.body;
    const previous = body.getAttribute('theme-mode');
    if (dark) body.setAttribute('theme-mode', 'dark');
    else body.removeAttribute('theme-mode');
    return () => {
      if (previous === null) body.removeAttribute('theme-mode');
      else body.setAttribute('theme-mode', previous);
    };
  }, [dark]);

  const isQueue = page === '下载队列';
  const selectableIds = isQueue
    ? []
    : rows.filter((row) => row.status === '未下载').map((row) => row.id);
  const selectableCount = selectableIds.length;
  const allPicked = selectableCount > 0 && selectableIds.every((id) => selected.includes(id));
  const activePreview = preview ?? shownPreview;

  const queueStats = { 下载中: 0, 已暂停: 0, 已完成: 0 };
  if (isQueue) {
    rows.forEach((row) => {
      if (Object.prototype.hasOwnProperty.call(queueStats, row.status)) queueStats[row.status] += 1;
    });
  }

  function openPreview(row) {
    setShownPreview(row);
    setPreview(row);
  }

  function closePreview() {
    setPreview(null);
  }

  function goPage(target) {
    if (target !== page) setPage(target);
  }

  function goGroup(target) {
    if (target !== group) setGroup(target);
  }

  function goView(target) {
    if (target !== view) setView(target);
  }

  const empty = rows.length === 0
    ? emptyState(page, query, group, setQuery, setGroup, setPage)
    : null;

  return (
    <div className="tg-app" data-demo="semi" data-page={page} data-view={view}>
      <aside className="tg-sidebar" aria-label="侧边栏">
        <div className="tg-brand">
          <span className="tg-brand-mark" aria-hidden="true">
            <IconSend size="small" />
          </span>
          <span className="tg-brand-text">
            <span className="tg-brand-name">TG Downloader</span>
            <span className="tg-brand-sub">媒体下载工作台</span>
          </span>
        </div>

        <nav className="tg-nav" aria-label="主导航">
          <button
            type="button"
            className="tg-nav-item"
            aria-current={page === '工作台' ? 'page' : undefined}
            onClick={() => goPage('工作台')}
          >
            <IconHome aria-hidden="true" />
            <span>工作台</span>
          </button>
          <button
            type="button"
            className="tg-nav-item"
            aria-current={page === '下载队列' ? 'page' : undefined}
            onClick={() => goPage('下载队列')}
          >
            <IconDownload aria-hidden="true" />
            <span>下载队列</span>
          </button>
        </nav>

        <section className="tg-groups" aria-labelledby="tg-groups-title">
          <h2 className="tg-groups-title" id="tg-groups-title">
            <IconFilter size="small" aria-hidden="true" />
            <span>群组过滤</span>
          </h2>
          <div className="tg-group-list" role="group" aria-labelledby="tg-groups-title">
            {groups.map((item) => (
              <button
                key={item}
                type="button"
                className="tg-group-item"
                aria-pressed={item === group}
                title={item}
                onClick={() => goGroup(item)}
              >
                <span className="tg-group-label">{item}</span>
              </button>
            ))}
          </div>
        </section>

        <div className="tg-speed" role="group" aria-label="传输速度">
          <div className="tg-speed-label">传输速度</div>
          <div className="tg-speed-lines">
            <span className="tg-speed-item tg-speed-down">↓ 12.6 MB/s</span>
            <span className="tg-speed-item tg-speed-up">↑ 320 KB/s</span>
          </div>
        </div>
      </aside>

      <main className="tg-main">
        <header className="tg-toolbar">
          <div className="tg-heading">
            <h1 className="tg-page-title">{page}</h1>
            <span className="tg-count">共 {rows.length} 项</span>
          </div>

          <Input
            className="tg-search"
            value={query}
            onChange={(value) => setQuery(value)}
            prefix={<IconSearch aria-hidden="true" />}
            showClear
            placeholder="搜索文件名"
            aria-label="搜索文件名"
          />

          <div className={`tg-toolbar-right${!isQueue ? ' tg-toolbar-right--workbench' : ''}`}>
            {!isQueue && (
              <>
                <div className="tg-seg" role="group" aria-label="视图切换">
                  <Button
                    className="tg-seg-btn"
                    size="small"
                    theme={view === '网格' ? 'light' : 'borderless'}
                    type={view === '网格' ? 'primary' : 'tertiary'}
                    icon={<IconGridView aria-hidden="true" />}
                    aria-pressed={view === '网格'}
                    onClick={() => goView('网格')}
                  >
                    网格
                  </Button>
                  <Button
                    className="tg-seg-btn"
                    size="small"
                    theme={view === '列表' ? 'light' : 'borderless'}
                    type={view === '列表' ? 'primary' : 'tertiary'}
                    icon={<IconListView aria-hidden="true" />}
                    aria-pressed={view === '列表'}
                    onClick={() => goView('列表')}
                  >
                    列表
                  </Button>
                </div>

                <span
                  className={`tg-picked${selected.length > 0 ? ' is-active' : ''}`}
                  aria-live="polite"
                  title={`可下载 ${selectableCount} 项，已选 ${selected.length} 项`}
                >
                  已选 {selected.length} 项
                </span>

                <div className="tg-action-buttons" role="group" aria-label="选择与下载">
                  <Button
                    theme="outline"
                    type="tertiary"
                    disabled={selectableCount === 0}
                    title={allPicked ? '清空已选' : '全选可下载的文件'}
                    onClick={selectAll}
                  >
                    全选
                  </Button>
                  <Button
                    theme="outline"
                    type="tertiary"
                    disabled={selectableCount === 0}
                    title="反选可下载的文件"
                    onClick={invert}
                  >
                    反选
                  </Button>
                  <Button
                    theme="solid"
                    type="primary"
                    icon={<IconDownload aria-hidden="true" />}
                    disabled={selected.length === 0}
                    title="将已选文件加入下载队列"
                    onClick={enqueue}
                  >
                    下载所选
                  </Button>
                </div>
              </>
            )}

            {isQueue && rows.length > 0 && (
              <div className="tg-qstats" role="group" aria-label="队列状态统计">
                <span className="tg-qstat" data-kind="downloading">
                  <i aria-hidden="true" />
                  下载中 <b>{queueStats.下载中}</b>
                </span>
                <span className="tg-qstat" data-kind="paused">
                  <i aria-hidden="true" />
                  已暂停 <b>{queueStats.已暂停}</b>
                </span>
                <span className="tg-qstat" data-kind="done">
                  <i aria-hidden="true" />
                  已完成 <b>{queueStats.已完成}</b>
                </span>
              </div>
            )}
          </div>
        </header>

        <div className="tg-scroll">
          {empty && (
            <div className="tg-empty-wrap">
              <Empty
                className="tg-empty"
                image={(
                  <span className="tg-empty-art" aria-hidden="true">
                    <IconImage size="extra-large" />
                  </span>
                )}
                title={empty.title}
                description={empty.description}
              >
                {empty.actionLabel && (
                  <Button theme="light" type="primary" onClick={empty.onAction}>
                    {empty.actionLabel}
                  </Button>
                )}
              </Empty>
            </div>
          )}

          {!empty && !isQueue && view === '网格' && (
            <div className="tg-grid">
              {rows.map((row, index) => (
                <MediaCard
                  key={row.id}
                  row={row}
                  index={index}
                  selected={row.status === '未下载' && selected.includes(row.id)}
                  onToggle={toggle}
                  onPreview={openPreview}
                  dark={dark}
                />
              ))}
            </div>
          )}

          {!empty && !isQueue && view === '列表' && (
            <div className="tg-list">
              <div className="tg-list-head" aria-hidden="true">
                <span className="tg-col-check" />
                <span className="tg-col-cover">封面</span>
                <span className="tg-col-title">文件名</span>
                <span className="tg-col-duration">时长</span>
                <span className="tg-col-size">大小</span>
                <span className="tg-col-group">来源</span>
                <span className="tg-col-status">状态</span>
              </div>
              <div className="tg-list-body">
                {rows.map((row, index) => (
                  <MediaListRow
                    key={row.id}
                    row={row}
                    index={index}
                    selected={row.status === '未下载' && selected.includes(row.id)}
                    onToggle={toggle}
                    onPreview={openPreview}
                  />
                ))}
              </div>
            </div>
          )}

          {!empty && isQueue && (
            <div className="tg-queue">
              {rows.map((row, index) => (
                <QueueItem
                  key={row.id}
                  row={row}
                  index={index}
                  onPause={pause}
                  onPreview={openPreview}
                />
              ))}
            </div>
          )}
        </div>
      </main>

      <Modal
        className="tg-preview-modal"
        visible={Boolean(preview)}
        onCancel={closePreview}
        footer={null}
        title="媒体详情"
        width={720}
        centered
        closeIcon={<IconClose aria-hidden="true" />}
      >
        {activePreview && <PreviewBody key={activePreview.id} row={activePreview} />}
      </Modal>
    </div>
  );
}
