import type {MediaRow} from './desktop';

export type DuplicateEntry = {
  row: MediaRow;
  quality: string | null;
  width: number | null;
  height: number | null;
  codec: string | null;
  evidence: string[];
  status: 'ready' | 'missing' | 'changed' | 'pending';
};

export type DuplicateResult = {
  target: DuplicateEntry;
  exact: DuplicateEntry[];
  otherQuality: DuplicateEntry[];
  similar: DuplicateEntry[];
  unavailable?: DuplicateEntry[];
  pending: number;
  missing: number;
};
