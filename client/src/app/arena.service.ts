import { Injectable, inject } from '@angular/core';
import { ToastService } from './toast.service';

/** The Arena is one shared Chrome window that the agents and the operator use together. Here it is only brought forward. */
@Injectable({ providedIn: 'root' })
export class ArenaService {
  private toast = inject(ToastService);
  readonly available = !!window.mrgoose?.tabs;

  async show(): Promise<boolean> {
    const r = await window.mrgoose?.tabs.show().catch(() => null);
    if (r?.ok) return true;
    this.toast.err(r?.note ? `Could not open the Arena · ${r.note}` : 'Could not open the Arena');
    return false;
  }
}
