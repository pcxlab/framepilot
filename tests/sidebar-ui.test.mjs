import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('Sidebar renders one continuous nav group (Projects first) without section labels or dividers', async () => {
  const src = await fs.readFile(path.join(repoRoot, 'app/src/components/Sidebar.tsx'), 'utf8');

  const expectedOrder = ['Projects', 'Workspace', 'Sync', 'EDL Plan', 'Intelligence', 'Deliverables'];
  const indices = expectedOrder.map(label => src.indexOf(`label: '${label}'`));
  for (let i = 0; i < indices.length; i++) {
    assert.ok(indices[i] >= 0, `Missing nav item ${expectedOrder[i]}`);
    if (i > 0) assert.ok(indices[i] > indices[i - 1], `Nav item ${expectedOrder[i]} is out of order`);
  }

  // No separate section labels or divider
  assert.equal(src.includes('ACTIVE PROJECT'), false);
  assert.equal(src.includes('PRODUCTION'), false);
  assert.equal(src.includes('MANAGE'), false);
  assert.equal(src.includes('nav-divider'), false);
  assert.equal(src.includes('project-pill'), false);

  // Single nav container preserved
  assert.ok(src.includes('<aside'));
  assert.ok(src.includes('<nav id="sidebar-nav"'));

  // Active project display sits inside bottom group immediately above Local Engine footer, read-only (no button/click)
  const bottomIdx = src.indexOf('className="sidebar-bottom"');
  const projCtxIdx = src.indexOf('sidebar-project-context');
  const footerIdx = src.indexOf('className="sidebar-footer"');
  assert.ok(bottomIdx >= 0 && projCtxIdx > bottomIdx && footerIdx > projCtxIdx);
  assert.equal(src.includes('projectInitial'), false);
  assert.ok(src.includes('No active project'));

  // Accessibility attributes preserved
  assert.ok(src.includes('aria-expanded={!collapsed}'));
  assert.ok(src.includes('aria-controls="sidebar-nav"'));
  assert.ok(src.includes("aria-current={isActive ? 'page' : undefined}"));
  assert.ok(src.includes('data-tooltip='));
  assert.ok(src.includes("className={collapsed ? 'sr-only' : 'nav-item-label'}"));

  // Local Engine status rendered in both expanded and collapsed modes
  assert.ok(src.includes('engine-compact'));
  assert.ok(src.includes('engine-status-row'));
  assert.ok(src.includes('engineSummary'));
});

test('App persists sidebar preference safely via localStorage with try/catch and defaults to expanded', async () => {
  const src = await fs.readFile(path.join(repoRoot, 'app/src/App.tsx'), 'utf8');
  assert.ok(src.includes("const SIDEBAR_COLLAPSED_KEY = 'framepilot.sidebarCollapsed'"));
  assert.ok(src.includes('window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)'));
  assert.ok(src.includes('window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY'));
  assert.ok(src.includes('catch'));
  assert.ok(src.includes('collapsed={sidebarCollapsed}'));
  assert.ok(src.includes('onToggleCollapse={handleToggleSidebar}'));
});

test('style.css keeps brand-row horizontal in both modes, supports tooltips, reduced motion, and stable bottom footer', async () => {
  const css = await fs.readFile(path.join(repoRoot, 'app/src/style.css'), 'utf8');
  assert.ok(css.includes('grid-template-columns: 264px minmax(0, 1fr);'));
  assert.ok(css.includes('grid-template-columns: 72px minmax(0, 1fr);'));
  assert.ok(css.includes('flex-direction: row;'));
  assert.ok(!/\.sidebar\.is-collapsed\s+\.brand-row\s*\{[^}]*flex-direction:\s*column/.test(css));
  assert.ok(css.includes('[data-tooltip]:hover::after'));
  assert.ok(css.includes('[data-tooltip]:focus-visible::after'));
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(css.includes('.sidebar-bottom'));
  assert.ok(!/@media \(max-width: 820px\)[\s\S]*?\.sidebar-footer\s*\{\s*display:\s*none;/.test(css));
});
