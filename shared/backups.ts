export type BackupSettings = {
  enabled: boolean;
  intervalHours: number;
  testDays: number;
  reserveGiB: number;
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
};

export const defaultBackupSettings: BackupSettings = {
  enabled: true,
  intervalHours: 1,
  testDays: 7,
  reserveGiB: 5,
  hourly: 24,
  daily: 30,
  weekly: 12,
  monthly: 12,
};

export type Snapshot = { id: string; time: string };
export type BackupStatus = {
  settings: BackupSettings;
  snapshots: Snapshot[];
  busy: string | null;
  destination: string;
  disk: { free: number; low: boolean; remote: boolean };
  repositoryBytes?: number;
  lastBackup?: number;
  lastCheck?: number;
  lastTest?: { time: number; snapshot: string; pages: number; files: number };
  errors: Record<string, string>;
  pending: boolean;
  active: string;
  previous?: string;
};
