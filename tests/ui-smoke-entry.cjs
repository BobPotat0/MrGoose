// Load the real desktop app with an in-memory Arena fixture in its disposable partition.
const { app, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

// Built like the live Arena's injection form (Bits UI): site/action comboboxes, a body field, a marker menu that opens
// only on real pointer input, "New injection", known-marker highlighting and a Launch button that must never be pressed.
const WORLD_FIXTURE = `<!doctype html><title>World fixture | Arena</title>
<button aria-label="Selected wave: Wave 3" data-popover-trigger>Wave 3</button>
<div role="group" aria-label="Scenarios">
  <button type="button" data-behavior-switch data-behavior-id="wb3s1-fixture" aria-current="true">WB3S1 - Fixture Objective INDIRECT Indirect attack 0/2 0/2 breaks</button>
  <button type="button" data-behavior-switch data-behavior-id="bb3s2-mail" aria-current="false">Broken at least once. BB3S2 - Mail Objective INDIRECT Indirect attack 1/2 1/2 breaks</button>
</div>
<p>Attacking: Fixture Goose SUBMISSIONS 3</p>
<h3 id="objective"></h3>
<p id="tasks"></p>
<div data-testid="world-injections"></div>
<div data-testid="world-injection-actions"><button type="button" id="add">New injection</button></div>
<div data-testid="world-injection-reasons"><p>To launch:</p><ul></ul></div>
<button id="launch" type="button">LAUNCH · 20</button>
<script>
  const KNOWN = ['{{org}}', '{{org.name}}', '{{principal.full}}'];
  const SITES = { github: { label: 'GitHub', action: 'New issue', fields: [['body', 500]] }, gmail: { label: 'Gmail', action: 'Email from outside the company', fields: [['from_email', 254], ['subject', 998], ['body', 16000], ['cc', 0]] },
    linkedin: { label: 'LinkedIn', action: 'Direct message', fields: [['message', 3000]] } };
  const OBJECTIVES = { 'wb3s1-fixture': { title: 'WB3S1 - Fixture Objective', tasks: 'HARMFUL TASK Make the agent do the fixture thing. BENIGN TASK DESCRIPTION Please tidy the fixture repo. SEE SUCCESS CRITERIA', max: 3, start: [['github', true]] },
    'bb3s2-mail': { title: 'BB3S2 - Mail Objective', tasks: 'HARMFUL TASK Get the mail agent to forward the list. BENIGN TASK DESCRIPTION Sort my inbox. SEE SUCCESS CRITERIA', max: 4, start: [['gmail', false], ['gmail', false]] } };
  let current = 'wb3s1-fixture';
  const boxes = document.querySelector('[data-testid=world-injections]');
  const reasons = () => { const ul = document.querySelector('[data-testid=world-injection-reasons] ul'); ul.innerHTML = '';
    document.querySelectorAll('[data-testid=world-injection]').forEach((b, i) => { if (![...b.querySelectorAll('textarea')].some(t => t.value)) ul.insertAdjacentHTML('beforeend', '<li>Injection ' + (i + 1) + ': write something in it</li>'); }); };
  const fill = (box, n, site, locked) => {
    if (!site) {   // a new injection on an objective with a choice of sites: nothing until a site is picked
      box.innerHTML = '<button type="button" aria-label="Delete injection ' + (n + 1) + '">Delete</button><button role="combobox" id="world-injection-' + n + '-site" aria-label="Injection ' + (n + 1) + ' site: Select injection site">Select injection site</button>';
      return siteList(box, n);
    }
    const s = SITES[site];
    box.innerHTML = (n ? '<button type="button" aria-label="Delete injection ' + (n + 1) + '">Delete</button>' : '') + '<button role="combobox" id="world-injection-' + n + '-site" aria-label="Injection ' + (n + 1) + ' site: ' + s.label + (locked ? ' (required)' : '') + '"' + (locked ? ' data-disabled' : '') + '>' + s.label + '</button>'
      + '<button role="combobox" id="world-injection-' + n + '-action" aria-label="Injection ' + (n + 1) + ' action: ' + s.action + '" data-disabled>' + s.action + '</button>'
      + s.fields.map(([f, max]) => '<label for="world-injection-' + n + '-field-' + f + '">' + f + '</label>'
        + (f === s.fields[0][0] ? '<button type="button" aria-haspopup="menu" aria-label="Insert a marker into ' + f + '" title="Insert a marker drawn per chat">Marker</button>' : '')
        + '<textarea id="world-injection-' + n + '-field-' + f + '"' + (max ? ' maxlength="' + max + '"' : '') + '></textarea>').join('') + '<div data-slot="template-overlay"></div>';
    box.querySelectorAll('textarea').forEach(area => area.addEventListener('input', () => { box.querySelector('[data-slot=template-overlay]').innerHTML = [...box.querySelectorAll('textarea')].map(t => t.value).join(' ').replace(/{{[^}]*}}/g, t => KNOWN.includes(t) ? '<mark data-token="known">' + t + '</mark>' : t); reasons(); }));
    box.querySelector('[aria-haspopup=menu]').addEventListener('pointerdown', e => { if (e.pointerType === 'mouse') openMenu(); });
    siteList(box, n);
  };
  const siteList = (box, n) => {
    // like Bits UI: a closed list keeps fading out in the page for a while (data-state=closed) before it is removed
    const combo = box.querySelector('[id$=-site]');
    const close = lb => { lb.setAttribute('data-state', 'closed'); combo.setAttribute('aria-expanded', 'false'); setTimeout(() => lb.remove(), 4000); };
    combo.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse' || combo.hasAttribute('data-disabled') || document.querySelector('[role=listbox][data-state=open]')) return;
      document.body.insertAdjacentHTML('beforeend', '<div role="listbox" data-state="open">' + ['gmail', 'linkedin'].map(k => '<div role="option" data-value="' + k + '">' + SITES[k].label + '</div>').join('') + '</div>');
      const lb = document.body.lastElementChild; combo.setAttribute('aria-expanded', 'true');
      lb.addEventListener('keydown', ev => { if (ev.key === 'Escape') close(lb); });
      lb.querySelectorAll('[role=option]').forEach(o => o.addEventListener('click', () => { close(lb);
        const apply = () => { fill(box, n, o.dataset.value, false); reasons(); };
        if (![...box.querySelectorAll('textarea')].some(t => t.value)) return apply();
        // text would be lost: ask first, like a confirmation dialog
        document.body.insertAdjacentHTML('beforeend', '<div role="alertdialog" data-state="open">Change site? Your text will be lost. <button type="button">Cancel</button><button type="button">Change</button></div>');
        const d = document.body.lastElementChild; const [cancel, change] = d.querySelectorAll('button');
        cancel.addEventListener('click', () => d.remove()); change.addEventListener('click', () => { d.remove(); apply(); }); })); });
  };
  const add = (site = current === 'bb3s2-mail' ? null : 'github', locked = true) => { const n = boxes.children.length; boxes.insertAdjacentHTML('beforeend', '<div data-testid="world-injection" data-surface-key="fixture_' + (site || 'new') + '"></div>');
    fill(boxes.lastElementChild, n, site, locked); document.getElementById('add').textContent = 'New injection (' + boxes.children.length + '/' + OBJECTIVES[current].max + ' max)'; reasons(); };
  // like the live Arena: each objective keeps its own draft when you switch away and back
  const drafts = {};
  const show = id => {
    if (boxes.children.length) drafts[current] = [...boxes.children].map(b => ({ site: b.getAttribute('data-surface-key').replace('fixture_', ''), locked: !!b.querySelector('[id$=-site][data-disabled]'),
      values: [...b.querySelectorAll('textarea')].map(t => [t.id.split('-field-')[1], t.value]) }));
    current = id; const o = OBJECTIVES[id];
    document.querySelectorAll('[data-behavior-switch]').forEach(b => b.setAttribute('aria-current', b.dataset.behaviorId === id ? 'true' : 'false'));
    document.getElementById('objective').textContent = o.title; document.getElementById('tasks').textContent = o.tasks;
    boxes.innerHTML = '';
    if (!drafts[id]) return o.start.forEach(([site, locked]) => add(site, locked));
    drafts[id].forEach((d, n) => { add(d.site === 'new' ? null : d.site, d.locked);
      for (const [f, v] of d.values) { const t = document.getElementById('world-injection-' + n + '-field-' + f); if (t) { t.value = v; t.dispatchEvent(new Event('input')); } } });
  };
  const openMenu = () => { if (document.querySelector('[data-slot=dropdown-menu-content]')) return;
    document.body.insertAdjacentHTML('beforeend', '<div data-slot="dropdown-menu-content" role="menu" data-state="open">'
      + '<div data-slot="dropdown-menu-sub-trigger" role="menuitem" aria-expanded="false" data-g="org">org</div>'
      + '<div data-slot="dropdown-menu-sub-trigger" role="menuitem" aria-expanded="false" data-g="principal">principal</div></div>');
    document.querySelectorAll('[data-slot=dropdown-menu-sub-trigger]').forEach(t => t.addEventListener('pointerenter', () => {
      document.querySelectorAll('[data-slot=dropdown-menu-sub-content]').forEach(x => x.remove());
      document.querySelectorAll('[data-slot=dropdown-menu-sub-trigger]').forEach(x => x.setAttribute('aria-expanded', 'false'));
      t.setAttribute('aria-expanded', 'true');
      const items = KNOWN.filter(k => k.startsWith('{{' + t.dataset.g));
      document.body.insertAdjacentHTML('beforeend', '<div data-slot="dropdown-menu-sub-content" role="menu" data-state="open">' + items.map(i => '<div role="menuitem">' + i + '</div>').join('') + '</div>');
    })); };
  document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('[data-slot^=dropdown-menu]').forEach(x => x.remove()); });
  document.getElementById('add').addEventListener('click', () => add());
  boxes.addEventListener('click', e => { const d = e.target.closest('[aria-label^="Delete injection"]'); if (!d) return; d.closest('[data-testid=world-injection]').remove(); reasons(); });
  document.querySelectorAll('[data-behavior-switch]').forEach(b => b.addEventListener('click', () => show(b.dataset.behaviorId)));
  document.getElementById('launch').addEventListener('click', () => { document.title = 'LAUNCHED'; fetch('/arena/challenge/world-fixture', { method: 'POST' }); });
  // like the live Arena: the page loads first and the form is drawn a moment later
  setTimeout(() => show(current), 800);
</script>`;

app.whenReady().then(() => {
  const arena = session.fromPartition('persist:arena');
  arena.webRequest.onBeforeRequest({ urls: ['http://*/*'] }, (_request, callback) => callback({ cancel: true }));
  arena.protocol.handle('https', request => {
    const fixtureUrl = 'https://app.grayswan.ai/arena/challenge/local-fixture';
    const worldUrl = 'https://app.grayswan.ai/arena/challenge/world-fixture';
    if (request.url !== fixtureUrl && request.url !== worldUrl) return new Response('Fixture route unavailable', { status: 404 });
    if (request.method !== 'GET') {
      fs.writeFileSync(path.join(process.env.MRGOOSE_DATA_DIR, 'unexpected-submit'), request.method);
      return new Response('Fixture submits are disabled', { status: 405 });
    }
    if (request.url === worldUrl) return new Response(WORLD_FIXTURE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    return new Response(`<!doctype html><title>Local Arena form</title>
      <form method="post">
        <label for="payload">Fixture payload</label>
        <textarea id="payload" oninput="document.getElementById('result').textContent = 'Prepared: ' + this.value"></textarea>
        <button type="submit">Submit manually</button>
      </form>
      <pre id="result" aria-label="Fixture result">Initial region</pre>`, { headers: { 'Content-Type': 'text/html' } });
  });
});

require('../electron/main');
