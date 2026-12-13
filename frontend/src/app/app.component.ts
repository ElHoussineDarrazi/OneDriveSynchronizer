import { Component, OnInit, OnDestroy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIf, NgFor, DatePipe } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';

interface AuthStatus {
  configured: boolean;
  authenticated: boolean;
  user: { displayName: string | null; mail: string | null } | null;
}

interface DriveItem {
  id: string;
  name: string;
  folder: boolean;
  size: number | null;
  lastModifiedDateTime: string | null;
  path: string;
}

interface BrowseResponse {
  path: string;
  items: DriveItem[];
}

interface SyncConfig {
  sourcePath: string;
  targetSubdir: string;
  includeDeleted: boolean;
}

interface SyncStats {
  downloaded: number;
  skipped: number;
  deleted: number;
  errors: number;
  processed?: number;
  total: number;
  totalBytes?: number;
  deltaLink?: string | null;
  finishedAt?: string;
  durationMs?: number;
  aborted?: boolean;
}

interface CurrentFile {
  name: string | null;
  path: string | null;
  kind: string;
  size: number | null;
  bytesDownloaded: number;
}

interface RunSnapshot {
  runId: string | null;
  running: boolean;
  phase: string;
  startedAt: string | null;
  elapsedMs: number;
  durationMs: number | null;
  config: SyncConfig | null;
  stats: SyncStats;
  totalBytes: number;
  currentFile: CurrentFile | null;
  bytesDownloaded: number;
  speedBps: number;
  aborted: boolean;
}

interface SyncStatus {
  running: boolean;
  config: SyncConfig | null;
  syncDir: string;
  lastRunAt: string | null;
  lastStats: SyncStats | null;
  lastErrors: { name: string; message: string }[];
  hasDeltaLink: boolean;
  run?: RunSnapshot | null;
}

interface HistoryRun {
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  sourcePath: string;
  targetSubdir: string;
  includeDeleted: boolean;
  aborted: boolean;
  stats: SyncStats;
  errors: { name: string; message: string }[];
}

interface JournalEntry {
  time: string;
  phase: string;
  kind: string;
  message: string;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [FormsModule, NgIf, NgFor, DatePipe],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit, OnDestroy {
  title = 'onedrive-synchronizer-frontend';
  loggedIn = false;
  showConfigPage = false;
  authConfigured = false;
  authLoading = true;
  authError: string | null = null;
  userName: string | null = null;
  userMail: string | null = null;

  // --- Navigateur OneDrive ---
  browsePath = '/';
  browseItems: DriveItem[] = [];
  browseLoading = false;
  browseError: string | null = null;
  selectedSource = '/';

  // --- Configuration de synchronisation ---
  targetSubdir = '';
  includeDeleted = false;
  configSaved = false;
  configError: string | null = null;
  syncing = false;
  syncError: string | null = null;
  syncResult: SyncStats | null = null;

  // --- Statut + temps reel ---
  syncStatus: SyncStatus | null = null;
  run: RunSnapshot | null = null;
  history: HistoryRun[] = [];
  journal: JournalEntry[] = [];
  recentFiles: { name: string; path: string | null; kind: string; size: number | null; at: string }[] = [];
  liveConnected = false;
  now = Date.now();
  private eventSource: EventSource | null = null;
  private tickHandle: ReturnType<typeof setInterval> | null = null;

  constructor(private http: HttpClient) {}

  ngOnInit(): void {
    this.readAuthMessage();
    this.refreshStatus();
    this.tickHandle = setInterval(() => { this.now = Date.now(); }, 1000);
  }

  ngOnDestroy(): void {
    if (this.tickHandle) clearInterval(this.tickHandle);
    this.disconnectLive();
  }

  private readAuthMessage(): void {
    const params = new URLSearchParams(window.location.search);
    const auth = params.get('auth');
    const authError = params.get('authError');
    const detail = params.get('detail');
    if (auth === 'success') {
      this.authError = null;
    } else if (authError) {
      const messages: Record<string, string> = {
        not_configured:
          'Authentification Microsoft non configurée sur le serveur (identifiants Entra ID manquants).',
        microsoft_error: detail || 'Microsoft a refusé la connexion.',
        missing_code: 'Réponse Microsoft incomplète (code manquant), réessayez.',
        invalid_state: 'Session de connexion invalide, réessayez.',
        token_exchange_failed: 'Échange du code avec Microsoft échoué' + (detail ? ' : ' + detail : '') + '.',
      };
      this.authError = messages[authError] || 'Erreur de connexion : ' + authError;
    }
    if (auth || authError) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }

  refreshStatus(): void {
    this.authLoading = true;
    this.http.get<AuthStatus>('/api/auth/status').subscribe({
      next: (status) => {
        this.authConfigured = status.configured;
        this.loggedIn = status.authenticated;
        this.userName = status.user?.displayName ?? null;
        this.userMail = status.user?.mail ?? null;
        this.authLoading = false;
        if (!status.configured && !this.authError) {
          this.authError =
            'Authentification Microsoft non configurée sur le serveur : ' +
            'définissez MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET et REDIRECT_URI dans le backend (voir backend/.env.example).';
        }
        if (status.authenticated) {
          this.loadSyncConfig();
          this.refreshSyncStatus();
          this.loadHistory();
          this.connectLive();
        }
      },
      error: () => {
        this.authLoading = false;
        this.authConfigured = false;
        this.loggedIn = false;
        if (!this.authError) {
          this.authError = 'Backend injoignable : impossible de vérifier le statut de connexion.';
        }
      },
    });
  }

  login(): void {
    window.location.href = '/api/auth/login';
  }

  logout(): void {
    this.http.post('/api/auth/logout', {}).subscribe({
      next: () => {
        this.loggedIn = false;
        this.userName = null;
        this.userMail = null;
        this.showConfigPage = false;
        this.disconnectLive();
      },
      error: () => this.refreshStatus(),
    });
  }

  showConfig(): void {
    this.showConfigPage = true;
    this.loadSyncConfig();
    this.browse('/');
    this.refreshSyncStatus();
    this.loadHistory();
  }

  backToDashboard(): void {
    this.showConfigPage = false;
    this.refreshSyncStatus();
    this.loadHistory();
  }

  // ---------- Navigateur OneDrive ----------

  browse(path?: string): void {
    const target = path ?? this.browsePath;
    this.browseLoading = true;
    this.browseError = null;
    this.http
      .get<BrowseResponse>('/api/drive/browse', { params: { path: target } })
      .subscribe({
        next: (resp) => {
          this.browsePath = resp.path || target;
          this.browseItems = resp.items || [];
          this.browseLoading = false;
        },
        error: (err) => {
          this.browseLoading = false;
          this.browseError = this.describeError(err, 'Impossible de lister le dossier OneDrive.');
        },
      });
  }

  openFolder(item: DriveItem): void {
    if (item.folder) {
      this.browse(item.path);
    }
  }

  parentPath(): string {
    if (!this.browsePath || this.browsePath === '/') return '/';
    const idx = this.browsePath.lastIndexOf('/');
    return idx <= 0 ? '/' : this.browsePath.slice(0, idx);
  }

  goParent(): void {
    this.browse(this.parentPath());
  }

  selectAsSource(item: DriveItem): void {
    this.selectedSource = item.path;
    this.configSaved = false;
  }

  selectCurrentAsSource(): void {
    this.selectedSource = this.browsePath;
    this.configSaved = false;
  }

  isSelected(item: DriveItem): boolean {
    return this.selectedSource === item.path;
  }

  formatSize(bytes: number | null | undefined): string {
    if (bytes == null) return '—';
    if (bytes < 1024) return bytes + ' o';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' Ko';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' Mo';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' Go';
  }

  formatSpeed(bytesPerSecond: number): string {
    if (!bytesPerSecond || bytesPerSecond <= 0) return '—';
    return this.formatSize(Math.round(bytesPerSecond)) + '/s';
  }

  formatDuration(ms: number | null | undefined): string {
    if (ms == null) return '—';
    const sec = Math.round(ms / 1000);
    if (sec < 60) return sec + ' s';
    const min = Math.floor(sec / 60);
    const rest = sec % 60;
    if (min < 60) return min + ' min ' + rest + ' s';
    const h = Math.floor(min / 60);
    return h + ' h ' + (min % 60) + ' min';
  }

  // ---------- Configuration & synchronisation ----------

  loadSyncConfig(): void {
    this.http.get<{ config: SyncConfig | null }>('/api/sync/config').subscribe({
      next: (resp) => {
        if (resp.config) {
          this.selectedSource = resp.config.sourcePath || '/';
          this.targetSubdir = resp.config.targetSubdir || '';
          this.includeDeleted = Boolean(resp.config.includeDeleted);
        }
      },
      error: () => {
        /* silencieux : le formulaire garde ses valeurs par defaut */
      },
    });
  }

  refreshSyncStatus(): void {
    this.http.get<SyncStatus>('/api/sync/status').subscribe({
      next: (s) => {
        this.syncStatus = s;
        if (s.run) this.run = s.run;
        this.syncing = Boolean(s.running);
      },
      error: () => { this.syncStatus = null; },
    });
  }

  loadHistory(): void {
    this.http.get<{ runs: HistoryRun[] }>('/api/sync/history').subscribe({
      next: (resp) => { this.history = resp.runs || []; },
      error: () => { this.history = []; },
    });
  }

  saveConfig(): void {
    this.configError = null;
    this.configSaved = false;
    const payload: SyncConfig = {
      sourcePath: this.selectedSource || '/',
      targetSubdir: (this.targetSubdir || '').trim(),
      includeDeleted: Boolean(this.includeDeleted),
    };
    this.http.post<{ config: SyncConfig }>('/api/sync/config', payload).subscribe({
      next: (resp) => {
        this.selectedSource = resp.config.sourcePath;
        this.targetSubdir = resp.config.targetSubdir;
        this.includeDeleted = resp.config.includeDeleted;
        this.configSaved = true;
        this.refreshSyncStatus();
      },
      error: (err) => {
        this.configError = this.describeError(err, 'Enregistrement de la configuration impossible.');
      },
    });
  }

  runSync(forceFull = false): void {
    this.syncError = null;
    this.syncResult = null;
    this.syncing = true;
    this.journal = [];
    this.recentFiles = [];
    this.http.post<{ stats?: SyncStats; started?: boolean }>('/api/sync/run?async=1', { forceFull }).subscribe({
      next: (resp) => {
        if (resp.stats) this.syncResult = resp.stats;
        // Le run continue en arriere-plan : la progression arrive par SSE.
        this.pushJournal('info', 'Démarrage de la synchronisation…');
        this.refreshSyncStatus();
      },
      error: (err) => {
        this.syncing = false;
        this.syncError = this.describeError(err, 'Synchronisation échouée.');
        this.refreshSyncStatus();
      },
    });
  }

  cancelSync(): void {
    this.http.post<{ cancelled: boolean }>('/api/sync/cancel', {}).subscribe({
      next: () => this.pushJournal('info', 'Demande d’annulation envoyée…'),
      error: (err) => {
        this.syncError = this.describeError(err, 'Annulation impossible.');
      },
    });
  }

  // ---------- Temps reel (SSE) ----------

  connectLive(): void {
    if (this.eventSource) return;
    try {
      this.eventSource = new EventSource('/api/sync/events');
    } catch (e) {
      return;
    }
    this.eventSource.onopen = () => { this.liveConnected = true; };
    this.eventSource.onerror = () => { this.liveConnected = false; };
    this.eventSource.onmessage = (msg) => {
      try {
        const payload = JSON.parse(msg.data);
        this.onLivePayload(payload);
      } catch (e) { /* message non-JSON ignore */ }
    };
  }

  disconnectLive(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.liveConnected = false;
  }

  private onLivePayload(payload: any): void {
    if (payload.snapshot) {
      this.run = payload.snapshot as RunSnapshot;
      this.syncing = Boolean(this.run.running);
    }
    if (payload.type !== 'event' || !payload.event) return;
    const evt = payload.event;
    this.handleEvent(evt);
  }

  private handleEvent(evt: any): void {
    const phase: string = evt.phase || '';
    const at = new Date().toISOString();
    switch (phase) {
      case 'start':
        this.pushJournal('info', 'Démarrage de la synchronisation…');
        break;
      case 'listing':
        if (evt.message) this.pushJournal('info', evt.message);
        break;
      case 'download':
        this.pushRecent(evt, 'download');
        this.pushJournal('download', 'Téléchargement : ' + (evt.path || evt.name || ''));
        break;
      case 'skip':
        this.pushRecent(evt, 'skip');
        break;
      case 'delete':
        this.pushRecent(evt, 'delete');
        this.pushJournal('delete', 'Suppression : ' + (evt.path || evt.name || ''));
        break;
      case 'error':
        this.pushJournal('error', (evt.path || evt.name || 'fichier') + ' — ' + (evt.message || 'erreur'));
        break;
      case 'done': {
        this.syncResult = (evt.stats || null) as SyncStats | null;
        this.syncing = false;
        const st = evt.stats || {};
        this.pushJournal('done', 'Terminé : ' + (st.downloaded ?? 0) + ' téléchargé(s), ' + (st.skipped ?? 0) + ' inchangé(s), ' + (st.errors ?? 0) + ' erreur(s) en ' + this.formatDuration(evt.durationMs));
        this.refreshSyncStatus();
        this.loadHistory();
        break;
      }
      case 'aborted':
        this.syncing = false;
        this.pushJournal('aborted', 'Synchronisation arrêtée.');
        this.refreshSyncStatus();
        this.loadHistory();
        break;
      default:
        break;
    }
    void at;
  }

  private pushJournal(kind: string, message: string): void {
    this.journal = [{ time: new Date().toLocaleTimeString('fr-FR'), phase: kind, kind, message }].concat(this.journal).slice(0, 120);
  }

  private pushRecent(evt: any, kind: string): void {
    const entry = {
      name: evt.name || this.fileName(evt.path) || 'fichier',
      path: evt.path || null,
      kind,
      size: evt.size != null ? evt.size : null,
      at: new Date().toLocaleTimeString('fr-FR'),
    };
    this.recentFiles = [entry].concat(this.recentFiles.filter((f) => f.path !== entry.path)).slice(0, 12);
  }

  private fileName(p: string | null | undefined): string | null {
    if (!p) return null;
    const parts = p.split('/');
    return parts[parts.length - 1] || null;
  }

  // ---------- Progression derivee ----------

  get overallPercent(): number {
    const r = this.run;
    if (!r) return 0;
    const total = r.stats.total || 0;
    if (total > 0) {
      const done = (r.stats.downloaded || 0) + (r.stats.skipped || 0) + (r.stats.deleted || 0) + (r.stats.errors || 0);
      return Math.min(100, Math.round((done / total) * 100));
    }
    const totalBytes = r.totalBytes || r.stats.totalBytes || 0;
    if (totalBytes > 0) return Math.min(100, Math.round(((r.bytesDownloaded || 0) / totalBytes) * 100));
    return r.running ? 0 : 100;
  }

  get bytesPercent(): number {
    const r = this.run;
    if (!r) return 0;
    const totalBytes = r.totalBytes || r.stats.totalBytes || 0;
    if (totalBytes <= 0) return 0;
    return Math.min(100, Math.round(((r.bytesDownloaded || 0) / totalBytes) * 100));
  }

  get totalBytesLabel(): number {
    const r = this.run;
    if (!r) return 0;
    return r.totalBytes || r.stats.totalBytes || 0;
  }

  get currentFilePercent(): number {
    const f = this.run?.currentFile;
    if (!f || !f.size || f.size <= 0) return 0;
    return Math.min(100, Math.round(((f.bytesDownloaded || 0) / f.size) * 100));
  }

  get elapsedLabel(): string {
    const r = this.run;
    if (!r?.startedAt) return '—';
    if (!r.running && r.durationMs != null) return this.formatDuration(r.durationMs);
    const start = new Date(r.startedAt).getTime();
    if (Number.isNaN(start)) return '—';
    return this.formatDuration(Math.max(0, this.now - start));
  }

  get etaLabel(): string {
    const r = this.run;
    if (!r?.running) return '—';
    const totalBytes = r.totalBytes || r.stats.totalBytes || 0;
    const doneBytes = r.bytesDownloaded || 0;
    const speed = r.speedBps || 0;
    if (totalBytes <= 0 || doneBytes <= 0 || speed <= 0 || doneBytes >= totalBytes) return '—';
    const remaining = totalBytes - doneBytes;
    return '≈ ' + this.formatDuration(Math.round((remaining / speed) * 1000));
  }

  phaseLabel(phase: string): string {
    const map: Record<string, string> = {
      idle: 'Au repos',
      listing: 'Lecture des changements…',
      download: 'Téléchargement…',
      done: 'Terminé',
      aborted: 'Arrêté',
    };
    return map[phase] || phase;
  }

  private describeError(err: HttpErrorResponse, fallback: string): string {
    const body = err.error as { detail?: string; error?: string } | null;
    if (err.status === 401) return 'Session Microsoft expirée : reconnectez-vous.';
    if (err.status === 503) return 'Authentification Microsoft non configurée sur le serveur.';
    if (err.status === 409) return 'Une synchronisation est déjà en cours.';
    if (body?.detail) return body.detail;
    if (body?.error) return body.error;
    return fallback;
  }
}
