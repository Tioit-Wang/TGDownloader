import {invoke} from '@tauri-apps/api/core';
import type {MediaRow} from './desktop';
import type {DuplicateEntry} from './DuplicateTypes';

export type Range = {kind: 'all'} | {kind: 'group'; peer: string} | {kind: 'directory'; directory: string} | {kind: 'single'; row: MediaRow};
export type Batch = {
  batch: string;
  indexed: number; entities: number; missing: number; denied: number; pending: number; changed: number;
  peers: string[]; directories: string[];
  entries: Record<number, DuplicateEntry>;
  groups: {kind: 'exact' | 'otherQuality' | 'similar'; members: number[]; evidence: string; recommended: number; reason: string}[];
};
export type Choice = {group: number; keep: number; remove: number[]};
export type Mode = 'records' | 'files';
export type Review = {
  snapshot: string; mode: Mode; keepIds: number[]; removeIds: number[]; estimatedBytes: number;
  entities: {ids: number[]; outsideRefs: number; protectedReason: string | null; bytes: number; estimatedBytes: number}[];
};
export type Receipt = {
  mode: Mode; releasedBytes: number;
  items: {id: number; status: 'removed' | 'protected' | 'failed'; reason: string | null; releasedBytes: number}[];
};
export const scan = (workspaceScope: string, range: Range) => invoke<Batch>('media_duplicate_scan', {workspaceScope, range});
export const preview = (workspaceScope: string, batch: string, choices: Choice[], mode: Mode) =>
  invoke<Review>('media_cleanup_preview', {workspaceScope, batch, choices, mode});
export const confirmReview = (workspaceScope: string, {snapshot, mode}: Review) =>
  invoke<Receipt>('media_cleanup_confirm', {workspaceScope, snapshot, mode});
