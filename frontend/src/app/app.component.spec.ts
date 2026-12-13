import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { AppComponent } from './app.component';

describe('AppComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AppComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it(`should have the 'onedrive-synchronizer-frontend' title`, () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app.title).toEqual('onedrive-synchronizer-frontend');
  });

  it('should render the Microsoft login button when logged out and not loading', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    app.loggedIn = false;
    app.authLoading = false;
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.login-card h1')?.textContent).toContain('OneDriveSynchronizer');
    expect(compiled.querySelector('.btn-microsoft')?.textContent).toContain('Se connecter avec Microsoft');
  });

  it('parentPath() remonte d\u2019un niveau', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    app.browsePath = '/Documents/Photos';
    expect(app.parentPath()).toBe('/Documents');
    app.browsePath = '/Documents';
    expect(app.parentPath()).toBe('/');
    app.browsePath = '/';
    expect(app.parentPath()).toBe('/');
  });

  it('formatSize() / formatSpeed() / formatDuration() met en forme', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app.formatSize(null)).toBe('—');
    expect(app.formatSize(512)).toBe('512 o');
    expect(app.formatSize(2048)).toContain('Ko');
    expect(app.formatSize(5 * 1024 * 1024)).toContain('Mo');
    expect(app.formatSpeed(0)).toBe('—');
    expect(app.formatSpeed(2048)).toContain('/s');
    expect(app.formatDuration(45000)).toBe('45 s');
    expect(app.formatDuration(125000)).toContain('min');
  });

  it('overallPercent() calcule la progression par fichiers puis par octets', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    app.run = {
      runId: 'r1', running: true, phase: 'download', startedAt: new Date().toISOString(),
      elapsedMs: 0, durationMs: null, config: null,
      stats: { downloaded: 1, skipped: 1, deleted: 0, errors: 0, processed: 2, total: 4, totalBytes: 1000 },
      totalBytes: 1000, currentFile: null, bytesDownloaded: 500, speedBps: 0, aborted: false,
    } as any;
    expect(app.overallPercent).toBe(50);
    expect(app.bytesPercent).toBe(50);
  });

  it('phaseLabel() traduit les phases du run', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app.phaseLabel('listing')).toContain('Lecture');
    expect(app.phaseLabel('done')).toBe('Terminé');
    expect(app.phaseLabel('aborted')).toBe('Arrêté');
  });
});
