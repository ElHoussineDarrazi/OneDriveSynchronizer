import { Component } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIf } from '@angular/common';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [FormsModule, NgIf],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent {
  title = 'onedrive-synchronizer-frontend';
  loggedIn = false;
  showConfigPage = false;
  selectedSource = '';
  selectedTarget = '';
  login() { this.loggedIn = true; }
  showConfig() { this.showConfigPage = true; }
  save() { alert('Synchronisation configurée : ' + this.selectedSource + ' -> ' + this.selectedTarget); }
}
