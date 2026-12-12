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
    expect(compiled.querySelector('h1')?.textContent).toContain('OneDriveSynchronizer');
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

  it('formatSize() met en forme les tailles', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app.formatSize(null)).toBe('—');
    expect(app.formatSize(512)).toBe('512 o');
    expect(app.formatSize(2048)).toContain('Ko');
    expect(app.formatSize(5 * 1024 * 1024)).toContain('Mo');
  });
});
