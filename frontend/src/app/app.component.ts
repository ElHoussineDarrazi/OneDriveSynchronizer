import { Component, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIf } from '@angular/common';
import { HttpClient } from '@angular/common/http';

interface AuthStatus {
  configured: boolean;
  authenticated: boolean;
  user: { displayName: string | null; mail: string | null } | null;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [FormsModule, NgIf],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit {
  title = 'onedrive-synchronizer-frontend';
  loggedIn = false;
  showConfigPage = false;
  selectedSource = '';
  selectedTarget = '';
  authConfigured = false;
  authLoading = true;
  authError: string | null = null;
  userName: string | null = null;
  userMail: string | null = null;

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
      // Nettoie l'URL sans recharger la page.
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
    // Redirige vers le backend, qui redirige ensuite vers la page Microsoft.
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

  showConfig(): void { this.showConfigPage = true; }

  save(): void { alert('Synchronisation configurée : ' + this.selectedSource + ' -> ' + this.selectedTarget); }
}
