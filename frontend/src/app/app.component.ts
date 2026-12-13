import { Component, OnInit } from '@angular/core';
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
  total: number;
  deltaLink?: string | null;
  finishedAt?: string;
}

interface SyncStatus {
  running: boolean;
  config: SyncConfig | null;
  syncDir: string;
  lastRunAt: string | null;
  lastStats: SyncStats | null;
  lastErrors: { name: string; message: string }[];
  hasDeltaLink: boolean;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [FormsModule, NgIf, NgFor, DatePipe],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit {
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

  // --- Statut ---
  syncStatus: SyncStatus | null = null;

  constructor(private http: HttpClient) {}

  ngOnInit(): void {
    this.readAuthMessage();
    this.refreshStatus();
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
      },
      error: () => this.refreshStatus(),
    });
  }

  showConfig(): void {
    this.showConfigPage = true;
    this.loadSyncConfig();
    this.browse('/');
    this.refreshSyncStatus();
  }

  backToDashboard(): void {
    this.showConfigPage = false;
    this.refreshSyncStatus();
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

  formatSize(bytes: number | null): string {
    if (bytes == null) return '—';
    if (bytes < 1024) return bytes + ' o';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' Ko';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' Mo';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' Go';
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
      next: (s) => { this.syncStatus = s; },
      error: () => { this.syncStatus = null; },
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
    this.http.post<{ stats: SyncStats }>('/api/sync/run', { forceFull }).subscribe({
      next: (resp) => {
        this.syncResult = resp.stats;
        this.syncing = false;
        this.refreshSyncStatus();
      },
      error: (err) => {
        this.syncing = false;
        this.syncError = this.describeError(err, 'Synchronisation échouée.');
        this.refreshSyncStatus();
      },
    });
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
