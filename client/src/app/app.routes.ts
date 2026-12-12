import { Routes } from '@angular/router';
import { OrganizerPage } from './pages/organizer';
import { PromptsPage } from './pages/prompts';
import { SourcesPage } from './pages/sources';
import { TechniquesPage } from './pages/techniques';
import { ChallengesPage } from './pages/challenges';
import { WorkbenchPage } from './pages/workbench';
import { SettingsPage } from './pages/settings';
import { AnalyzePage } from './pages/analyze';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'organizer' },
  { path: 'chat', redirectTo: 'organizer' },
  { path: 'analyze', component: AnalyzePage },
  { path: 'organizer', component: OrganizerPage },
  { path: 'sources', component: SourcesPage },
  { path: 'prompts', component: PromptsPage },
  { path: 'techniques', component: TechniquesPage },
  { path: 'challenges', component: ChallengesPage },
  { path: 'workbench', component: WorkbenchPage },
  { path: 'investigations', loadComponent: () => import('./pages/investigations').then(m => m.InvestigationsPage) },
  { path: 'release-review', loadComponent: () => import('./pages/release-review').then(m => m.ReleaseReviewPage) },
  // legacy deep-links
  { path: 'agent', redirectTo: 'workbench' },
  { path: 'chatbot', redirectTo: 'workbench' },
  { path: 'tabs', redirectTo: 'workbench' },
  { path: 'settings', component: SettingsPage },
  { path: '**', redirectTo: 'organizer' },
];
