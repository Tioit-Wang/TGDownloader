import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Card,
  Checkbox,
  ConfigProvider,
  Descriptions,
  Empty,
  Input,
  Layout,
  Menu,
  Modal,
  Progress,
  Segmented,
  Select,
  Table,
  Tag,
  theme,
} from 'antd';
import {
  AppstoreOutlined,
  CaretRightOutlined,
  CheckCircleOutlined,
  CheckOutlined,
  CloseOutlined,
  CloudDownloadOutlined,
  DownloadOutlined,
  EyeOutlined,
  FilterOutlined,
  PauseCircleOutlined,
  PauseOutlined,
  SearchOutlined,
  SwapOutlined,
  SyncOutlined,
  TeamOutlined,
  UnorderedListOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import zhCN from 'antd/locale/zh_CN';
import 'antd/dist/reset.css';
import './style.css';
import { useDemo } from '../shared';

const FONT_FAMILY = '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif';
const ALL_GROUPS = '全部群组';

const NAV_ITEMS = [
  { key: '工作台', icon: <AppstoreOutlined aria-hidden="true" />, label: '工作台' },
  { key: '下载队列', icon: <DownloadOutlined aria-hidden="true" />, label: '下载队列' },
];
const NAV_OPTIONS = NAV_ITEMS.map(({ key, icon, label }) => ({ value: key, icon, label }));
const VIEW_OPTIONS = [
  { value: '网格', icon: <AppstoreOutlined aria-hidden="true" />, label: '网格' },
  { value: '列表', icon: <UnorderedListOutlined aria-hidden="true" />, label: '列表' },
];

function cssVars(token) {
  return {
    '--wb-primary': token.colorPrimary,
    '--wb-primary-hover': token.colorPrimaryHover,
    '--wb-primary-bg': token.colorPrimaryBg,
    '--wb-primary-border': token.colorPrimaryBorder,
    '--wb-layout': token.colorBgLayout,
    '--wb-panel': token.colorBgContainer,
    '--wb-elevated': token.colorBgElevated,
    '--wb-fill': token.colorFillAlter,
    '--wb-fill-2': token.colorFillSecondary,
    '--wb-fill-3': token.colorFillTertiary,
    '--wb-border': token.colorBorderSecondary,
    '--wb-border-strong': token.colorBorder,
    '--wb-text': token.colorText,
    '--wb-text-2': token.colorTextSecondary,
    '--wb-text-3': token.colorTextTertiary,
    '--wb-success': token.colorSuccess,
    '--wb-warning': token.colorWarning,
    '--wb-error': token.colorError,
    '--wb-info': token.colorInfo,
    '--wb-radius': `${token.borderRadius}px`,
    '--wb-radius-sm': `${token.borderRadiusSM}px`,
    '--wb-radius-lg': `${token.borderRadiusLG}px`,
    '--wb-font': token.fontFamily,
    '--wb-shadow-secondary': token.boxShadowSecondary,
  };
}

function useNarrow(breakpoint = 760) {
  const query = `(max-width: ${breakpoint}px)`;
  const [narrow, setNarrow] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia(query);
    const update = (event) => setNarrow(event.matches);
    setNarrow(mql.matches);
    if (mql.addEventListener) mql.addEventListener('change', update);
    else mql.addListener(update);
    return () => {
      if (mql.removeEventListener) mql.removeEventListener('change', update);
      else mql.removeListener(update);
    };
  }, [query]);

  return narrow;
}

function useReducedMotion() {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia(query);
    const update = (event) => setReduced(event.matches);
    setReduced(mql.matches);
    if (mql.addEventListener) mql.addEventListener('change', update);
    else mql.addListener(update);
    return () => {
      if (mql.removeEventListener) mql.removeEventListener('change', update);
      else mql.removeListener(update);
    };
  }, []);

  return reduced;
}

function progressValue(row) {
  if (row.status === '已完成') return 100;
  const value = Number(row.progress);
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function progressStatus(status) {
  if (status === '已完成') return 'success';
  if (status === '已暂停') return 'normal';
  return 'active';
}

function Brand({ compact = false }) {
  return (
    <div className={`wb-brand${compact ? ' wb-brand--compact' : ''}`}>
      <span className="wb-logo" aria-hidden="true"><CloudDownloadOutlined /></span>
      <span className="wb-brand-text">
        <span className="wb-brand-name">TG Downloader</span>
        <span className="wb-brand-sub">桌面工作台</span>
      </span>
    </div>
  );
}

function StatusTag({ status }) {
  let color = 'default';
  let icon = null;
  if (status === '下载中') {
    color = 'processing';
    icon = <SyncOutlined aria-hidden="true" />;
  } else if (status === '已暂停') {
    color = 'warning';
    icon = <PauseCircleOutlined aria-hidden="true" />;
  } else if (status === '已完成') {
    color = 'success';
    icon = <CheckCircleOutlined aria-hidden="true" />;
  }
  return <Tag className="wb-status-tag" color={color} variant="filled" icon={icon}>{status}</Tag>;
}

function CoverMedia({ src, alt = '', large = false }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    const fallbackProps = alt ? { role: 'img', 'aria-label': alt } : { 'aria-hidden': true };
    return (
      <span className={`wb-cover-fallback${large ? ' is-large' : ''}`} {...fallbackProps}>
        <VideoCameraOutlined />
        {large ? <span>封面不可用</span> : null}
      </span>
    );
  }

  return (
    <img
      className="wb-cover-img"
      src={src}
      alt={alt}
      loading={large ? 'eager' : 'lazy'}
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function ProgressIndicator({ row }) {
  const percent = progressValue(row);
  return (
    <Progress
      className="wb-progress"
      percent={percent}
      size="small"
      showInfo={false}
      status={progressStatus(row.status)}
      strokeColor={row.status === '已暂停' ? 'var(--wb-warning)' : undefined}
      aria-label={`${row.title} 下载进度 ${percent}%`}
    />
  );
}

function CoverBlock({ row, onPreview, onToggle, selected = false }) {
  const selectable = row.status === '未下载';
  return (
    <div className="wb-cover-wrap">
      <button
        type="button"
        className="wb-cover-btn"
        onClick={() => onPreview(row)}
        aria-label={`查看 ${row.title} 的封面大图`}
        title="查看封面大图与详情"
      >
        <CoverMedia src={row.cover} />
        <span className="wb-cover-veil" aria-hidden="true">
          <EyeOutlined />
          <span>查看详情</span>
        </span>
        <span className="wb-cover-duration">{row.duration}</span>
      </button>
      {onToggle ? (
        selectable ? (
          <span className="wb-cover-check">
            <Checkbox
              checked={selected}
              onChange={() => onToggle(row.id)}
              aria-label={`选择 ${row.title}`}
            />
          </span>
        ) : (
          <span className="wb-cover-status"><StatusTag status={row.status} /></span>
        )
      ) : null}
    </div>
  );
}

function MetaLine({ row }) {
  return (
    <div className="wb-meta">
      <span className="wb-size">{row.size}</span>
      <span className="wb-sep" aria-hidden="true">·</span>
      <span className="wb-source" title={row.group}>
        <TeamOutlined className="wb-source-icon" aria-hidden="true" />
        <span className="wb-source-text">{row.group}</span>
      </span>
    </div>
  );
}

function MediaGrid({ rows, selectedSet, onToggle, onPreview }) {
  return (
    <ul className="wb-grid" aria-label="媒体文件">
      {rows.map((row, index) => {
        const isSelected = selectedSet.has(row.id);
        return (
          <li
            key={row.id}
            className="wb-media"
            data-media={row.id}
            style={{ '--wb-i': Math.min(index, 9) }}
          >
            <Card
              className={`wb-card${isSelected ? ' is-selected' : ''}`}
              size="small"
              hoverable
              cover={(
                <CoverBlock
                  row={row}
                  onPreview={onPreview}
                  onToggle={onToggle}
                  selected={isSelected}
                />
              )}
            >
              <div className="wb-media-title" title={row.title}>{row.title}</div>
              <MetaLine row={row} />
            </Card>
          </li>
        );
      })}
    </ul>
  );
}

function QueueGrid({ rows, onPreview, onPause }) {
  return (
    <ul className="wb-grid wb-queue-grid" aria-label="下载队列">
      {rows.map((row, index) => {
        const percent = progressValue(row);
        const paused = row.status === '已暂停';
        const done = row.status === '已完成';
        return (
          <li
            key={row.id}
            className="wb-media"
            data-media={row.id}
            style={{ '--wb-i': Math.min(index, 9) }}
          >
            <Card
              className="wb-card wb-qcard"
              size="small"
              hoverable
              cover={<CoverBlock row={row} onPreview={onPreview} />}
            >
              <div className="wb-media-title" title={row.title}>{row.title}</div>
              <MetaLine row={row} />
              <div className="wb-qbar">
                <ProgressIndicator row={row} />
              </div>
              <div className="wb-qfoot">
                <div className="wb-qstate">
                  <StatusTag status={row.status} />
                  <span className="wb-qpercent wb-num">{percent}%</span>
                </div>
                {done ? null : (
                  <Button
                    size="small"
                    type={paused ? 'primary' : 'default'}
                    icon={paused ? <CaretRightOutlined aria-hidden="true" /> : <PauseOutlined aria-hidden="true" />}
                    onClick={() => onPause(row.id)}
                  >
                    {paused ? '继续' : '暂停'}
                  </Button>
                )}
              </div>
            </Card>
          </li>
        );
      })}
    </ul>
  );
}

function MediaTable({
  rows,
  workbench,
  selectedIds,
  selectableCount,
  onToggle,
  onSelectAll,
  onPreview,
  onPause,
}) {
  const fileColumn = {
    title: '文件',
    key: 'file',
    render: (_, row) => (
      <div className="wb-file-cell">
        <button
          type="button"
          className="wb-thumb-btn"
          onClick={() => onPreview(row)}
          aria-label={`查看 ${row.title} 的封面大图`}
          title="查看封面大图与详情"
        >
          <CoverMedia src={row.cover} />
        </button>
        <span className="wb-row-title" title={row.title}>{row.title}</span>
      </div>
    ),
  };

  const durationColumn = {
    title: '时长',
    dataIndex: 'duration',
    key: 'duration',
    width: 68,
    align: 'right',
    render: (value) => <span className="wb-num">{value}</span>,
  };

  const sizeColumn = {
    title: '大小',
    dataIndex: 'size',
    key: 'size',
    width: 78,
    align: 'right',
    render: (value) => <span className="wb-num">{value}</span>,
  };

  const sourceColumn = {
    title: '来源',
    dataIndex: 'group',
    key: 'group',
    width: workbench ? 120 : 112,
    render: (value) => <span className="wb-cell-ellipsis" title={value}>{value}</span>,
  };

  const statusColumn = {
    title: '状态',
    dataIndex: 'status',
    key: 'status',
    width: 88,
    render: (value) => <StatusTag status={value} />,
  };

  const progressColumn = {
    title: '进度',
    key: 'progress',
    width: 156,
    render: (_, row) => (
      <div className="wb-cell-progress">
        <ProgressIndicator row={row} />
        <span className="wb-cell-percent wb-num">{progressValue(row)}%</span>
      </div>
    ),
  };

  const actionColumn = {
    title: '操作',
    key: 'action',
    width: 88,
    align: 'center',
    render: (_, row) => {
      if (row.status === '已完成') {
        return <span className="wb-table-muted" aria-label="已完成，无可用操作">—</span>;
      }
      const paused = row.status === '已暂停';
      return (
        <Button
          size="small"
          type={paused ? 'primary' : 'default'}
          icon={paused ? <CaretRightOutlined aria-hidden="true" /> : <PauseOutlined aria-hidden="true" />}
          onClick={() => onPause(row.id)}
        >
          {paused ? '继续' : '暂停'}
        </Button>
      );
    },
  };

  const columns = workbench
    ? [fileColumn, durationColumn, sizeColumn, sourceColumn, statusColumn]
    : [fileColumn, durationColumn, sizeColumn, sourceColumn, statusColumn, progressColumn, actionColumn];

  const rowSelection = workbench ? {
    columnWidth: 42,
    selectedRowKeys: selectedIds,
    getCheckboxProps: (row) => ({
      disabled: row.status !== '未下载',
      'aria-label': row.status === '未下载'
        ? `选择 ${row.title}`
        : `${row.title}（${row.status}，不可选择）`,
    }),
    onSelect: (row) => {
      if (row.status === '未下载') onToggle(row.id);
    },
    onSelectAll: () => {
      if (selectableCount > 0) onSelectAll();
    },
  } : undefined;

  return (
    <div className="wb-table-wrap">
      <Table
        className="wb-table"
        columns={columns}
        dataSource={rows}
        rowKey="id"
        size="small"
        tableLayout="fixed"
        pagination={false}
        scroll={{ x: workbench ? 560 : 760 }}
        rowSelection={rowSelection}
        onRow={(row) => ({ 'data-media': row.id })}
      />
    </div>
  );
}

function EmptyState({ mode, query, group, allGroup, onClearSearch, onResetGroup, onGoWorkbench }) {
  const trimmed = query.trim();
  const queueMode = mode === 'queue';
  let title = '';
  if (queueMode) {
    if (trimmed) title = `没有找到包含“${trimmed}”的队列任务`;
    else if (group !== allGroup) title = `“${group}”下暂无队列任务`;
    else title = '队列中还没有下载任务';
  } else if (trimmed) {
    title = `没有找到包含“${trimmed}”的文件`;
  } else if (group !== allGroup) {
    title = `“${group}”下暂无文件`;
  } else {
    title = '暂无可下载的文件';
  }

  const showClear = Boolean(query);
  const showAllGroups = group !== allGroup;
  const showGoWorkbench = queueMode && !query && !showAllGroups;

  return (
    <div className="wb-empty">
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span className="wb-empty-text">{title}</span>} />
      {showClear || showAllGroups || showGoWorkbench ? (
        <div className="wb-empty-actions">
          {showClear ? <Button onClick={onClearSearch}>清除搜索</Button> : null}
          {showAllGroups ? <Button onClick={onResetGroup}>查看全部群组</Button> : null}
          {showGoWorkbench ? <Button type="primary" onClick={onGoWorkbench}>前往工作台</Button> : null}
        </div>
      ) : null}
    </div>
  );
}

function PreviewModal({ row, styleVars, workbench, isSelected, onClose, onToggle, onPause }) {
  const open = Boolean(row);
  let footer = null;

  if (row) {
    const buttons = [<Button key="close" onClick={onClose}>关闭</Button>];
    if (workbench && row.status === '未下载') {
      buttons.push(
        <Button
          key="select"
          type={isSelected ? 'default' : 'primary'}
          icon={isSelected ? <CloseOutlined aria-hidden="true" /> : <CheckOutlined aria-hidden="true" />}
          onClick={() => onToggle(row.id)}
        >
          {isSelected ? '取消选中' : '选中文件'}
        </Button>,
      );
    } else if (row.status === '下载中') {
      buttons.push(
        <Button key="pause" icon={<PauseOutlined aria-hidden="true" />} onClick={() => onPause(row.id)}>暂停下载</Button>,
      );
    } else if (row.status === '已暂停') {
      buttons.push(
        <Button key="resume" type="primary" icon={<CaretRightOutlined aria-hidden="true" />} onClick={() => onPause(row.id)}>继续下载</Button>,
      );
    }
    footer = buttons;
  }

  const items = row ? [
    { key: 'duration', label: '时长', children: row.duration },
    { key: 'size', label: '大小', children: row.size },
    { key: 'group', label: '来源', children: row.group },
    { key: 'status', label: '状态', children: <StatusTag status={row.status} /> },
    ...(row.status !== '未下载' ? [{
      key: 'progress',
      label: '进度',
      children: (
        <div className="wb-preview-progress">
          <ProgressIndicator row={row} />
          <span className="wb-preview-percent wb-num">{progressValue(row)}%</span>
        </div>
      ),
    }] : []),
  ] : [];

  return (
    <Modal
      open={open}
      title="文件详情"
      centered
      width={760}
      onCancel={onClose}
      footer={footer}
      destroyOnHidden
      mask={{ closable: true }}
      rootClassName="wb-preview-modal"
    >
      {row ? (
        <div className="wb-preview" style={styleVars}>
          <div className="wb-preview-media">
            <CoverMedia src={row.cover} alt={`${row.title} 的封面大图`} large />
            <span className="wb-preview-duration">{row.duration}</span>
          </div>
          <div className="wb-preview-info">
            <h2 className="wb-preview-name">{row.title}</h2>
            <Descriptions
              className="wb-preview-desc"
              column={1}
              size="small"
              colon={false}
              items={items}
            />
            {workbench && row.status === '未下载' ? (
              <p className="wb-preview-hint">选中后关闭弹窗，在工作台点击“下载所选”加入队列。</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

function Workbench({ dark }) {
  const {
    page,
    setPage,
    groups: rawGroups,
    group,
    setGroup,
    query,
    setQuery,
    view,
    setView,
    rows: rawRows,
    selected: rawSelected,
    toggle,
    selectAll,
    invert,
    enqueue,
    pause,
    preview,
    setPreview,
  } = useDemo();

  const groups = Array.isArray(rawGroups) ? rawGroups : [];
  const allRows = Array.isArray(rawRows) ? rawRows : [];
  const selectedIds = Array.isArray(rawSelected) ? rawSelected : [];
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const narrow = useNarrow(760);
  const { token } = theme.useToken();
  const styleVars = useMemo(() => cssVars(token), [token]);

  const workbench = page === '工作台';
  const queueRows = useMemo(
    () => (workbench ? [] : allRows.filter((row) => row.status !== '未下载')),
    [allRows, workbench],
  );
  const displayRows = workbench ? allRows : queueRows;
  const selectableRows = useMemo(
    () => (workbench ? allRows.filter((row) => row.status === '未下载') : []),
    [allRows, workbench],
  );
  const allSelected = selectableRows.length > 0
    && selectedIds.length === selectableRows.length
    && selectableRows.every((row) => selectedSet.has(row.id));

  const queueCounts = useMemo(() => {
    const counts = { active: 0, paused: 0, done: 0 };
    if (workbench) return counts;
    for (const row of queueRows) {
      if (row.status === '下载中') counts.active += 1;
      else if (row.status === '已暂停') counts.paused += 1;
      else if (row.status === '已完成') counts.done += 1;
    }
    return counts;
  }, [queueRows, workbench]);

  const previewRow = preview ? (allRows.find((row) => row.id === preview.id) || preview) : null;
  const previewSelected = previewRow ? selectedSet.has(previewRow.id) : false;
  const allGroup = groups.includes(ALL_GROUPS) ? ALL_GROUPS : (groups[0] || ALL_GROUPS);

  const groupItems = useMemo(() => groups.map((name) => ({
    key: name,
    icon: <TeamOutlined aria-hidden="true" />,
    label: <span className="wb-group-label" title={name}>{name}</span>,
  })), [groups]);
  const groupOptions = useMemo(
    () => groups.map((name) => ({ label: name, value: name })),
    [groups],
  );

  function handleNav(nextKey) {
    if (nextKey !== page) setPage(nextKey);
  }

  function handleGroup(nextKey) {
    if (nextKey && nextKey !== group) setGroup(nextKey);
  }

  return (
    <div
      className="tg-antd"
      data-demo="antd"
      data-theme={dark ? 'dark' : 'light'}
      style={styleVars}
    >
      <Layout className="wb-layout">
        {!narrow ? (
          <Layout.Sider width={184} theme="light" trigger={null} className="wb-sider">
            <Brand />
            <Menu
              className="wb-side-menu wb-nav-menu"
              mode="inline"
              inlineIndent={12}
              items={NAV_ITEMS}
              selectedKeys={[page]}
              onClick={({ key }) => handleNav(key)}
              aria-label="主导航"
            />
            <div className="wb-groups">
              <div className="wb-groups-title">群组</div>
              <Menu
                className="wb-side-menu wb-group-menu"
                mode="inline"
                inlineIndent={12}
                items={groupItems}
                selectedKeys={[group]}
                onClick={({ key }) => handleGroup(key)}
                aria-label="群组筛选"
              />
            </div>
            <div className="wb-speed" role="group" aria-label="当前传输速度">
              <div className="wb-speed-title">传输速度</div>
              <div className="wb-speed-line wb-speed-down">
                <span className="wb-speed-arrow">↓</span> <span className="wb-speed-value">12.6 MB/s</span>
              </div>
              <div className="wb-speed-line wb-speed-up">
                <span className="wb-speed-arrow">↑</span> <span className="wb-speed-value">320 KB/s</span>
              </div>
            </div>
          </Layout.Sider>
        ) : null}

        <Layout className="wb-main">
          {narrow ? (
            <header className="wb-mobilebar">
              <div className="wb-mobilebar-row">
                <Brand compact />
                <Segmented
                  className="wb-mobile-nav"
                  value={page}
                  onChange={handleNav}
                  options={NAV_OPTIONS}
                  aria-label="主导航"
                />
              </div>
              <div className="wb-mobilebar-row wb-mobilebar-filter">
                <Select
                  className="wb-mobile-select"
                  value={group}
                  options={groupOptions}
                  onChange={handleGroup}
                  prefix={<FilterOutlined aria-hidden="true" />}
                  popupMatchSelectWidth={false}
                  aria-label="按群组筛选"
                />
                <div className="wb-mobile-speed" role="group" aria-label="当前传输速度">
                  <span className="wb-speed-line wb-speed-down">
                    <span className="wb-speed-arrow">↓</span> <span className="wb-speed-value">12.6 MB/s</span>
                  </span>
                  <span className="wb-speed-line wb-speed-up">
                    <span className="wb-speed-arrow">↑</span> <span className="wb-speed-value">320 KB/s</span>
                  </span>
                </div>
              </div>
            </header>
          ) : null}

          <header className="wb-header">
            <div className="wb-titlebar">
              <div className="wb-title-group">
                <h1 className="wb-title">{page}</h1>
                <span className="wb-count" title={`共 ${displayRows.length} 项`}>{displayRows.length}</span>
              </div>
              <div className="wb-title-extra">
                {workbench ? (
                  selectedIds.length > 0 ? (
                    <span className="wb-selected-note" role="status">已选 {selectedIds.length} 项</span>
                  ) : null
                ) : (
                  <div className="wb-queue-summary" aria-label="队列状态概览">
                    <span className="wb-summary-item">
                      <i className="wb-summary-dot is-active" aria-hidden="true" />
                      下载中 <span className="wb-num">{queueCounts.active}</span>
                    </span>
                    <span className="wb-summary-item">
                      <i className="wb-summary-dot is-paused" aria-hidden="true" />
                      已暂停 <span className="wb-num">{queueCounts.paused}</span>
                    </span>
                    <span className="wb-summary-item">
                      <i className="wb-summary-dot is-done" aria-hidden="true" />
                      已完成 <span className="wb-num">{queueCounts.done}</span>
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="wb-toolbar">
              <Input
                className="wb-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索文件名"
                prefix={<SearchOutlined aria-hidden="true" />}
                allowClear
                aria-label="搜索文件名"
              />
              <div className="wb-tools">
                <Segmented
                  className="wb-view-switch"
                  value={view}
                  onChange={setView}
                  options={VIEW_OPTIONS}
                  aria-label="切换显示方式"
                />
                {workbench ? (
                  <div className="wb-selection-actions" role="group" aria-label="批量选择">
                    <Button
                      icon={allSelected ? <CloseOutlined aria-hidden="true" /> : <CheckOutlined aria-hidden="true" />}
                      disabled={selectableRows.length === 0}
                      onClick={selectAll}
                      title={allSelected ? '清空已选文件' : '全选未下载文件'}
                    >
                      {allSelected ? '清空' : '全选'}
                    </Button>
                    <Button
                      icon={<SwapOutlined aria-hidden="true" />}
                      disabled={selectableRows.length === 0}
                      onClick={invert}
                      title="反选未下载文件"
                    >
                      反选
                    </Button>
                    <Button
                      className="wb-download-btn"
                      type="primary"
                      icon={<DownloadOutlined aria-hidden="true" />}
                      disabled={selectedIds.length === 0}
                      onClick={enqueue}
                      title="将已选文件加入下载队列"
                    >
                      下载所选
                      {selectedIds.length > 0 ? (
                        <span className="wb-btn-count" aria-hidden="true">{selectedIds.length}</span>
                      ) : null}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          </header>

          <Layout.Content className="wb-content">
            {displayRows.length === 0 ? (
              <EmptyState
                mode={workbench ? 'workbench' : 'queue'}
                query={query}
                group={group}
                allGroup={allGroup}
                onClearSearch={() => setQuery('')}
                onResetGroup={() => setGroup(allGroup)}
                onGoWorkbench={() => setPage('工作台')}
              />
            ) : view === '网格' ? (
              workbench ? (
                <MediaGrid
                  rows={displayRows}
                  selectedSet={selectedSet}
                  onToggle={toggle}
                  onPreview={setPreview}
                />
              ) : (
                <QueueGrid
                  rows={displayRows}
                  onPreview={setPreview}
                  onPause={pause}
                />
              )
            ) : (
              <MediaTable
                rows={displayRows}
                workbench={workbench}
                selectedIds={selectedIds}
                selectableCount={selectableRows.length}
                onToggle={toggle}
                onSelectAll={selectAll}
                onPreview={setPreview}
                onPause={pause}
              />
            )}
          </Layout.Content>
        </Layout>
      </Layout>

      <PreviewModal
        row={previewRow}
        styleVars={styleVars}
        workbench={workbench}
        isSelected={previewSelected}
        onClose={() => setPreview(null)}
        onToggle={toggle}
        onPause={pause}
      />
    </div>
  );
}

export default function App({ dark = false }) {
  const reduceMotion = useReducedMotion();
  const config = useMemo(() => ({
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: '#1677ff',
      fontSize: 13,
      fontFamily: FONT_FAMILY,
      motion: !reduceMotion,
    },
    components: {
      Menu: {
        itemHeight: 36,
        itemMarginBlock: 2,
        itemMarginInline: 6,
        iconMarginInlineEnd: 8,
        iconSize: 15,
        itemBorderRadius: 6,
        itemSelectedColor: dark ? '#69b1ff' : '#0958d9',
      },
      Table: {
        cellPaddingBlockSM: 9,
        cellPaddingInlineSM: 10,
        cellFontSizeSM: 13,
      },
    },
  }), [dark, reduceMotion]);

  return (
    <ConfigProvider
      locale={zhCN}
      theme={config}
      button={{ autoInsertSpace: false }}
    >
      <Workbench dark={dark} />
    </ConfigProvider>
  );
}
