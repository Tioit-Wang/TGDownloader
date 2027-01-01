import { useEffect, useMemo, useState } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Checkbox,
  CloseButton,
  Drawer,
  Group,
  MantineProvider,
  Modal,
  NavLink,
  Paper,
  Progress,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import {
  IconBrandTelegram,
  IconCheck,
  IconDownload,
  IconFilter,
  IconFolders,
  IconInbox,
  IconLayoutDashboard,
  IconLayoutGrid,
  IconList,
  IconMenu2,
  IconPhotoOff,
  IconPlayerPause,
  IconPlayerPlay,
  IconSearch,
  IconSearchOff,
  IconSwitchHorizontal,
  IconUsers,
} from '@tabler/icons-react';
import '@mantine/core/styles.css';
import './style.css';
import { useDemo } from '../shared';

const FONT_FAMILY =
  'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';

const theme = {
  fontFamily: FONT_FAMILY,
  headings: { fontFamily: FONT_FAMILY },
};

const NAV_CLASSES = {
  root: 'tg-nav-link',
  section: 'tg-nav-section',
  body: 'tg-nav-body',
  label: 'tg-nav-label',
};

const STATUS_COLOR = {
  未下载: 'gray',
  下载中: 'blue',
  已暂停: 'yellow',
  已完成: 'green',
};

const PROGRESS_COLOR = {
  下载中: 'blue',
  已暂停: 'yellow',
  已完成: 'green',
};

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, number));
}

function Brand() {
  return (
    <div className="tg-brand">
      <span className="tg-brand-mark" aria-hidden="true">
        <IconBrandTelegram size={17} stroke={1.9} />
      </span>
      <span className="tg-brand-name">TG Downloader</span>
    </div>
  );
}

function CoverArt({ row, alt = '', eager = false }) {
  const [failed, setFailed] = useState(false);

  if (!row.cover || failed) {
    return (
      <span className="tg-cover-fallback" aria-hidden="true">
        <IconPhotoOff size={22} stroke={1.5} />
      </span>
    );
  }

  return (
    <img
      className="tg-cover-img"
      src={row.cover}
      alt={alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function StatusBadge({ status, variant = 'light', className = '' }) {
  return (
    <Badge
      variant={variant}
      color={STATUS_COLOR[status] || 'gray'}
      radius="sm"
      className={`tg-status${className ? ` ${className}` : ''}`}
    >
      {status}
    </Badge>
  );
}

function SelectCheckbox({ row, checked, onToggle, size = 'xs' }) {
  const selectable = row.status === '未下载';

  return (
    <Checkbox
      size={size}
      radius="sm"
      checked={checked}
      disabled={!selectable}
      onChange={() => onToggle(row.id)}
      aria-label={
        selectable
          ? `选择 ${row.title}`
          : `${row.title}，当前${row.status}，不可选择`
      }
    />
  );
}

function SidebarContent({
  page,
  onPage,
  groups,
  group,
  onGroup,
  queueCount,
  showBrand = true,
}) {
  return (
    <div className="tg-sidebar-inner">
      {showBrand && <Brand />}

      <div className="tg-sidebar-scroll">
        <Stack component="nav" gap={2} aria-label="主导航" className="tg-nav-list">
          <NavLink
            component="button"
            type="button"
            classNames={NAV_CLASSES}
            active={page === '工作台'}
            aria-current={page === '工作台' ? 'page' : undefined}
            onClick={() => onPage('工作台')}
            label="工作台"
            leftSection={<IconLayoutDashboard size={16} stroke={1.7} aria-hidden="true" />}
          />
          <NavLink
            component="button"
            type="button"
            classNames={NAV_CLASSES}
            active={page === '下载队列'}
            aria-current={page === '下载队列' ? 'page' : undefined}
            onClick={() => onPage('下载队列')}
            label="下载队列"
            leftSection={<IconDownload size={16} stroke={1.7} aria-hidden="true" />}
            rightSection={
              queueCount > 0 ? (
                <span className="tg-nav-count" aria-hidden="true">
                  {queueCount}
                </span>
              ) : undefined
            }
          />
        </Stack>

        <div className="tg-side-divider" />

        <div className="tg-group-heading">
          <IconFilter size={13} stroke={1.8} aria-hidden="true" />
          <span>群组过滤</span>
        </div>

        <Stack component="nav" gap={2} aria-label="群组过滤" className="tg-nav-list">
          {groups.map((name) => (
            <NavLink
              key={name}
              component="button"
              type="button"
              classNames={NAV_CLASSES}
              active={group === name}
              aria-pressed={group === name}
              onClick={() => onGroup(name)}
              label={
                <span className="tg-nav-group-label" title={name}>
                  {name}
                </span>
              }
              leftSection={
                name === '全部群组' ? (
                  <IconFolders size={16} stroke={1.7} aria-hidden="true" />
                ) : (
                  <IconUsers size={16} stroke={1.7} aria-hidden="true" />
                )
              }
            />
          ))}
        </Stack>
      </div>

      <div className="tg-speed" role="group" aria-label="网络速度">
        <div className="tg-speed-row">
          <span className="tg-speed-label">下行</span>
          <span className="tg-speed-value">
            <span className="tg-speed-arrow tg-speed-arrow--down" aria-hidden="true">
              ↓
            </span>{' '}
            12.6 MB/s
          </span>
        </div>
        <div className="tg-speed-row">
          <span className="tg-speed-label">上行</span>
          <span className="tg-speed-value">
            <span className="tg-speed-arrow tg-speed-arrow--up" aria-hidden="true">
              ↑
            </span>{' '}
            320 KB/s
          </span>
        </div>
      </div>
    </div>
  );
}

function MediaGrid({ rows, selectedSet, toggle, setPreview }) {
  return (
    <div className="tg-grid">
      {rows.map((row, index) => {
        const selectable = row.status === '未下载';
        const selected = selectedSet.has(row.id);
        const showProgress = row.status === '下载中' || row.status === '已暂停';
        const progress = clampPercent(row.progress);

        return (
          <Paper
            key={row.id}
            withBorder
            radius="md"
            className="tg-card"
            data-media={row.id}
            data-selected={selected ? 'true' : 'false'}
            style={{ '--tg-i': Math.min(index, 11) }}
          >
            <div className="tg-thumb">
              <button
                type="button"
                className="tg-thumb-btn"
                onClick={() => setPreview(row)}
                aria-label={`查看大图：${row.title}`}
              >
                <CoverArt row={row} />
                <span className="tg-duration">{row.duration}</span>
              </button>

              <div
                className={`tg-thumb-check${
                  selectable ? '' : ' tg-thumb-check--disabled'
                }`}
              >
                <SelectCheckbox
                  row={row}
                  checked={selected}
                  onToggle={toggle}
                />
              </div>

              {!selectable && (
                <StatusBadge
                  status={row.status}
                  variant="filled"
                  className="tg-thumb-status"
                />
              )}

              {showProgress && (
                <Progress
                  value={progress}
                  color={PROGRESS_COLOR[row.status] || 'blue'}
                  size={3}
                  radius={0}
                  className="tg-thumb-progress"
                  aria-label={`${row.title} 下载进度 ${progress}%`}
                />
              )}
            </div>

            <div className="tg-card-body">
              <div className="tg-card-title" title={row.title}>
                {row.title}
              </div>
              <div className="tg-card-meta">
                <span className="tg-size">{row.size}</span>
                <span className="tg-meta-dot" aria-hidden="true">
                  ·
                </span>
                <span className="tg-source" title={`来源：${row.group}`}>
                  <IconUsers size={12} stroke={1.7} aria-hidden="true" />
                  <span className="tg-source-text">{row.group}</span>
                </span>
              </div>
            </div>
          </Paper>
        );
      })}
    </div>
  );
}

function WorkbenchTable({ rows, selectedSet, toggle, setPreview }) {
  return (
    <div className="tg-table-wrap">
      <Table
        highlightOnHover
        withRowBorders={false}
        className="tg-table tg-table--workbench"
      >
        <colgroup>
          <col style={{ width: 40 }} />
          <col />
          <col style={{ width: 64 }} />
          <col style={{ width: 84 }} />
          <col style={{ width: 124 }} />
          <col style={{ width: 86 }} />
        </colgroup>
        <Table.Thead>
          <Table.Tr>
            <Table.Th scope="col" className="tg-col-check">
              <span className="tg-sr-only">选择</span>
            </Table.Th>
            <Table.Th scope="col">文件名</Table.Th>
            <Table.Th scope="col" className="tg-num">
              时长
            </Table.Th>
            <Table.Th scope="col" className="tg-num">
              大小
            </Table.Th>
            <Table.Th scope="col">来源</Table.Th>
            <Table.Th scope="col">状态</Table.Th>
          </Table.Tr>
        </Table.Thead>

        <Table.Tbody>
          {rows.map((row, index) => {
            const selected = selectedSet.has(row.id);

            return (
              <Table.Tr
                key={row.id}
                data-media={row.id}
                data-selected={selected ? 'true' : undefined}
                className={`tg-row${selected ? ' tg-row--selected' : ''}`}
                style={{ '--tg-i': Math.min(index, 11) }}
              >
                <Table.Td className="tg-cell-check">
                  <div className="tg-check-center">
                    <SelectCheckbox
                      row={row}
                      checked={selected}
                      onToggle={toggle}
                    />
                  </div>
                </Table.Td>
                <Table.Td>
                  <div className="tg-file-cell">
                    <button
                      type="button"
                      className="tg-list-thumb"
                      onClick={() => setPreview(row)}
                      aria-label={`查看大图：${row.title}`}
                    >
                      <CoverArt row={row} />
                    </button>
                    <div className="tg-file-info">
                      <span className="tg-file-title" title={row.title}>
                        {row.title}
                      </span>
                    </div>
                  </div>
                </Table.Td>
                <Table.Td className="tg-num tg-nowrap">{row.duration}</Table.Td>
                <Table.Td className="tg-num tg-nowrap">{row.size}</Table.Td>
                <Table.Td>
                  <span className="tg-cell-ellipsis" title={row.group}>
                    {row.group}
                  </span>
                </Table.Td>
                <Table.Td>
                  <StatusBadge status={row.status} />
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </div>
  );
}

function QueueTable({ rows, pause, setPreview }) {
  return (
    <div className="tg-table-wrap">
      <Table
        highlightOnHover
        withRowBorders={false}
        className="tg-table tg-table--queue"
      >
        <colgroup>
          <col />
          <col style={{ width: 60 }} />
          <col style={{ width: 78 }} />
          <col style={{ width: 116 }} />
          <col style={{ width: 84 }} />
          <col style={{ width: 154 }} />
          <col style={{ width: 92 }} />
        </colgroup>
        <Table.Thead>
          <Table.Tr>
            <Table.Th scope="col">文件</Table.Th>
            <Table.Th scope="col" className="tg-num">
              时长
            </Table.Th>
            <Table.Th scope="col" className="tg-num">
              大小
            </Table.Th>
            <Table.Th scope="col">来源</Table.Th>
            <Table.Th scope="col">状态</Table.Th>
            <Table.Th scope="col">进度</Table.Th>
            <Table.Th scope="col" className="tg-col-action">
              操作
            </Table.Th>
          </Table.Tr>
        </Table.Thead>

        <Table.Tbody>
          {rows.map((row, index) => {
            const progress = clampPercent(row.progress);

            return (
              <Table.Tr
                key={row.id}
                data-media={row.id}
                className="tg-row"
                style={{ '--tg-i': Math.min(index, 11) }}
              >
                <Table.Td>
                  <div className="tg-file-cell">
                    <button
                      type="button"
                      className="tg-list-thumb"
                      onClick={() => setPreview(row)}
                      aria-label={`查看大图：${row.title}`}
                    >
                      <CoverArt row={row} />
                    </button>
                    <div className="tg-file-info">
                      <span className="tg-file-title" title={row.title}>
                        {row.title}
                      </span>
                    </div>
                  </div>
                </Table.Td>
                <Table.Td className="tg-num tg-nowrap">{row.duration}</Table.Td>
                <Table.Td className="tg-num tg-nowrap">{row.size}</Table.Td>
                <Table.Td>
                  <span className="tg-cell-ellipsis" title={row.group}>
                    {row.group}
                  </span>
                </Table.Td>
                <Table.Td>
                  <StatusBadge status={row.status} />
                </Table.Td>
                <Table.Td>
                  <div className="tg-progress-wrap">
                    <Progress
                      value={progress}
                      color={PROGRESS_COLOR[row.status] || 'blue'}
                      size={6}
                      radius="xl"
                      className="tg-progress-bar"
                      aria-label={`${row.title} 下载进度 ${progress}%`}
                    />
                    <span className="tg-progress-value">{progress}%</span>
                  </div>
                </Table.Td>
                <Table.Td className="tg-cell-action">
                  {row.status === '下载中' && (
                    <Button
                      variant="default"
                      size="xs"
                      radius="md"
                      leftSection={
                        <IconPlayerPause size={13} stroke={1.9} aria-hidden="true" />
                      }
                      onClick={() => pause(row.id)}
                    >
                      暂停
                    </Button>
                  )}
                  {row.status === '已暂停' && (
                    <Button
                      variant="light"
                      color="blue"
                      size="xs"
                      radius="md"
                      leftSection={
                        <IconPlayerPlay size={13} stroke={1.9} aria-hidden="true" />
                      }
                      onClick={() => pause(row.id)}
                    >
                      继续
                    </Button>
                  )}
                  {row.status === '已完成' && (
                    <span className="tg-noop" aria-label="下载已完成，无需操作">
                      —
                    </span>
                  )}
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </div>
  );
}

function EmptyState({ icon: Icon, title, description, action }) {
  return (
    <div className="tg-empty">
      <span className="tg-empty-icon" aria-hidden="true">
        <Icon size={22} stroke={1.5} />
      </span>
      <div className="tg-empty-title">{title}</div>
      <p className="tg-empty-text">{description}</p>
      {action && <div className="tg-empty-action">{action}</div>}
    </div>
  );
}

function PreviewDetails({ row }) {
  const hasProgress = row.status !== '未下载';
  const progress = clampPercent(row.progress);

  return (
    <div className="tg-preview">
      <div className="tg-preview-stage">
        <CoverArt row={row} alt={`${row.title} 封面`} eager />
      </div>

      <div className="tg-preview-body">
        <div className="tg-preview-head">
          <Title order={3} className="tg-preview-title">
            {row.title}
          </Title>
          <StatusBadge status={row.status} />
        </div>

        <div className="tg-preview-meta">
          <div className="tg-meta-item">
            <span className="tg-meta-label">时长</span>
            <span className="tg-meta-value">{row.duration}</span>
          </div>
          <div className="tg-meta-item">
            <span className="tg-meta-label">大小</span>
            <span className="tg-meta-value">{row.size}</span>
          </div>
          <div className="tg-meta-item">
            <span className="tg-meta-label">来源</span>
            <span className="tg-meta-value">{row.group}</span>
          </div>
          <div className="tg-meta-item">
            <span className="tg-meta-label">进度</span>
            <span className="tg-meta-value">
              {hasProgress ? `${progress}%` : '尚未下载'}
            </span>
          </div>
        </div>

        {hasProgress && (
          <div className="tg-preview-progress">
            <Progress
              value={progress}
              color={PROGRESS_COLOR[row.status] || 'blue'}
              size={6}
              radius="xl"
              className="tg-preview-progress-bar"
              aria-label={`下载进度 ${progress}%`}
            />
            <span className="tg-preview-progress-note">
              {row.status === '已完成'
                ? '下载已完成'
                : row.status === '已暂停'
                  ? '下载已暂停，可在下载队列继续'
                  : '正在下载'}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export default function App({ dark }) {
  const {
    page,
    setPage,
    groups,
    group,
    setGroup,
    query,
    setQuery,
    view,
    setView,
    rows,
    selected,
    toggle,
    selectAll,
    invert,
    enqueue,
    pause,
    preview,
    setPreview,
  } = useDemo();

  const [navOpen, setNavOpen] = useState(false);
  const [lastPreview, setLastPreview] = useState(null);
  const [focusActionId, setFocusActionId] = useState(null);

  useEffect(() => {
    if (preview) setLastPreview(preview);
  }, [preview]);

  useEffect(() => {
    if (focusActionId === null) return;
    const button = document.querySelector(
      `.tg-table--queue tr[data-media="${focusActionId}"] .tg-cell-action button`,
    );
    button?.focus();
    setFocusActionId(null);
  }, [focusActionId, rows]);

  const handlePause = (id) => {
    setFocusActionId(id);
    pause(id);
  };

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectableRows = useMemo(
    () => rows.filter((row) => row.status === '未下载'),
    [rows],
  );
  const queueRows = useMemo(
    () => rows.filter((row) => row.status !== '未下载'),
    [rows],
  );

  const isWorkbench = page === '工作台';
  const allSelected =
    selectableRows.length > 0 &&
    selectableRows.every((row) => selectedSet.has(row.id));

  const downloadingCount = queueRows.filter((row) => row.status === '下载中').length;
  const pausedCount = queueRows.filter((row) => row.status === '已暂停').length;
  const completedCount = queueRows.filter((row) => row.status === '已完成').length;

  const trimmedQuery = query.trim();
  const shownPreview = preview || lastPreview;

  const handlePage = (nextPage) => {
    setPage(nextPage);
    setNavOpen(false);
  };

  const handleGroup = (nextGroup) => {
    setGroup(nextGroup);
    setNavOpen(false);
  };

  const headerCount = isWorkbench
    ? `共 ${rows.length} 项`
    : `共 ${queueRows.length} 个任务`;

  let content = null;

  if (isWorkbench) {
    if (rows.length === 0) {
      content = (
        <EmptyState
          icon={trimmedQuery ? IconSearchOff : IconInbox}
          title={trimmedQuery ? '没有找到匹配的媒体' : '暂无媒体文件'}
          description={
            trimmedQuery
              ? `未找到文件名包含“${trimmedQuery}”的媒体，试试其他关键词。`
              : group !== '全部群组'
                ? '当前群组没有可展示的媒体，可切换到全部群组查看。'
                : '当前没有可展示的媒体。'
          }
          action={
            trimmedQuery ? (
              <Button
                variant="default"
                size="xs"
                radius="md"
                onClick={() => setQuery('')}
              >
                清除搜索
              </Button>
            ) : group !== '全部群组' ? (
              <Button
                variant="default"
                size="xs"
                radius="md"
                onClick={() => setGroup('全部群组')}
              >
                查看全部群组
              </Button>
            ) : undefined
          }
        />
      );
    } else if (view === '列表') {
      content = (
        <WorkbenchTable
          rows={rows}
          selectedSet={selectedSet}
          toggle={toggle}
          setPreview={setPreview}
        />
      );
    } else {
      content = (
        <MediaGrid
          rows={rows}
          selectedSet={selectedSet}
          toggle={toggle}
          setPreview={setPreview}
        />
      );
    }
  } else if (queueRows.length === 0) {
    content = (
      <EmptyState
        icon={trimmedQuery ? IconSearchOff : group !== '全部群组' ? IconInbox : IconDownload}
        title={
          trimmedQuery || group !== '全部群组'
            ? '当前筛选下没有下载任务'
            : '暂无下载任务'
        }
        description={
          trimmedQuery || group !== '全部群组'
            ? '可清除搜索或切换到全部群组后再查看。'
            : '在工作台勾选未下载的媒体，点击“下载所选”后，任务会出现在这里。'
        }
        action={
          trimmedQuery ? (
            <Button
              variant="default"
              size="xs"
              radius="md"
              onClick={() => setQuery('')}
            >
              清除搜索
            </Button>
          ) : group !== '全部群组' ? (
            <Button
              variant="default"
              size="xs"
              radius="md"
              onClick={() => setGroup('全部群组')}
            >
              查看全部群组
            </Button>
          ) : undefined
        }
      />
    );
  } else {
    content = (
      <QueueTable rows={queueRows} pause={handlePause} setPreview={setPreview} />
    );
  }

  return (
    <MantineProvider theme={theme} forceColorScheme={dark ? 'dark' : 'light'}>
      <div
        className="tg-app"
        data-demo="mantine"
        data-scheme={dark ? 'dark' : 'light'}
      >
        <aside className="tg-sidebar" aria-label="侧边栏">
          <SidebarContent
            page={page}
            onPage={handlePage}
            groups={groups}
            group={group}
            onGroup={handleGroup}
            queueCount={queueRows.length}
          />
        </aside>

        <Drawer
          opened={navOpen}
          onClose={() => setNavOpen(false)}
          position="left"
          size={244}
          title={<Brand />}
          withinPortal={false}
          overlayProps={{ backgroundOpacity: 0.45, blur: 1 }}
          closeButtonProps={{ 'aria-label': '关闭导航' }}
          classNames={{
            inner: 'tg-drawer-inner',
            content: 'tg-drawer-content',
            header: 'tg-drawer-header',
            body: 'tg-drawer-body',
          }}
        >
          <SidebarContent
            page={page}
            onPage={handlePage}
            groups={groups}
            group={group}
            onGroup={handleGroup}
            queueCount={queueRows.length}
            showBrand={false}
          />
        </Drawer>

        <main className="tg-main">
          <header className="tg-header">
            <div className="tg-topline">
              <div className="tg-title-group">
                <ActionIcon
                  variant="default"
                  size="md"
                  radius="md"
                  className="tg-menu-btn"
                  onClick={() => setNavOpen(true)}
                  aria-label="打开导航"
                  aria-haspopup="dialog"
                >
                  <IconMenu2 size={18} stroke={1.8} aria-hidden="true" />
                </ActionIcon>
                <Title order={2} className="tg-title">
                  {isWorkbench ? '工作台' : '下载队列'}
                </Title>
                <Text component="span" size="xs" c="dimmed" className="tg-count">
                  {headerCount}
                </Text>
              </div>

              <div className="tg-head-controls">
                <TextInput
                  className="tg-search"
                  classNames={{ input: 'tg-search-input' }}
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  placeholder="搜索文件名"
                  aria-label="搜索文件名"
                  size="sm"
                  radius="md"
                  leftSection={<IconSearch size={15} stroke={1.8} aria-hidden="true" />}
                  rightSection={
                    query ? (
                      <CloseButton
                        size="sm"
                        aria-label="清除搜索"
                        onClick={() => setQuery('')}
                      />
                    ) : undefined
                  }
                  rightSectionPointerEvents={query ? 'all' : undefined}
                />

                {isWorkbench && (
                  <SegmentedControl
                    className="tg-view-switch"
                    value={view}
                    onChange={(nextView) => {
                      if (nextView === '网格' || nextView === '列表') {
                        setView(nextView);
                      }
                    }}
                    data={[
                      {
                        value: '网格',
                        label: (
                          <span className="tg-seg-label">
                            <IconLayoutGrid size={14} stroke={1.8} aria-hidden="true" />
                            网格
                          </span>
                        ),
                      },
                      {
                        value: '列表',
                        label: (
                          <span className="tg-seg-label">
                            <IconList size={15} stroke={1.8} aria-hidden="true" />
                            列表
                          </span>
                        ),
                      },
                    ]}
                    size="sm"
                    radius="md"
                    aria-label="切换视图"
                  />
                )}
              </div>
            </div>

            {isWorkbench ? (
              <div className="tg-toolbar">
                <div className="tg-selection-info">
                  <span className="tg-selection-count">
                    已选 <strong>{selected.length}</strong> 项
                  </span>
                  <span className="tg-selection-hint">
                    {selectableRows.length === 0
                      ? '当前没有可选择的未下载项'
                      : '仅未下载项可勾选'}
                  </span>
                </div>

                <Group gap={8} wrap="nowrap" className="tg-actions">
                  <Button
                    variant="default"
                    size="xs"
                    radius="md"
                    leftSection={<IconCheck size={14} stroke={2} aria-hidden="true" />}
                    onClick={selectAll}
                    disabled={selectableRows.length === 0}
                  >
                    {allSelected ? '取消全选' : '全选'}
                  </Button>
                  <Button
                    variant="default"
                    size="xs"
                    radius="md"
                    leftSection={
                      <IconSwitchHorizontal size={14} stroke={1.8} aria-hidden="true" />
                    }
                    onClick={invert}
                    disabled={selectableRows.length === 0}
                  >
                    反选
                  </Button>
                  <Button
                    variant="filled"
                    size="xs"
                    radius="md"
                    leftSection={
                      <IconDownload size={14} stroke={1.8} aria-hidden="true" />
                    }
                    onClick={enqueue}
                    disabled={selected.length === 0}
                  >
                    下载所选
                  </Button>
                </Group>
              </div>
            ) : queueRows.length > 0 ? (
              <div className="tg-queue-summary" role="group" aria-label="队列概况">
                <span className="tg-summary-item">
                  <span className="tg-summary-dot tg-summary-dot--blue" aria-hidden="true" />
                  下载中 {downloadingCount}
                </span>
                <span className="tg-summary-item">
                  <span className="tg-summary-dot tg-summary-dot--yellow" aria-hidden="true" />
                  已暂停 {pausedCount}
                </span>
                <span className="tg-summary-item">
                  <span className="tg-summary-dot tg-summary-dot--green" aria-hidden="true" />
                  已完成 {completedCount}
                </span>
              </div>
            ) : null}
          </header>

          <div className="tg-content">{content}</div>
        </main>

        <Modal
          opened={Boolean(preview)}
          onClose={() => setPreview(null)}
          title="媒体详情"
          centered
          size="800px"
          radius="md"
          withinPortal={false}
          closeButtonProps={{ 'aria-label': '关闭弹窗' }}
          overlayProps={{ backgroundOpacity: 0.55, blur: 2 }}
          classNames={{
            inner: 'tg-modal-inner',
            content: 'tg-modal-content',
            header: 'tg-modal-header',
            body: 'tg-modal-body',
            title: 'tg-modal-title',
            overlay: 'tg-modal-overlay',
          }}
        >
          {shownPreview && <PreviewDetails row={shownPreview} />}
        </Modal>
      </div>
    </MantineProvider>
  );
}
