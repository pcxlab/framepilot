import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { E2E_API_URL, E2E_FIXTURES_DIR, PROD_PROJECT_ID } from './env.mjs';

function runFfprobe(filePath: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', c => { stdout += c; });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`ffprobe exit ${code}`))));
  });
}

async function uploadFixtureToActiveProject(fileName: string) {
  const fullPath = path.join(E2E_FIXTURES_DIR, fileName);
  const bytes = await fs.readFile(fullPath);
  const resp = await fetch(`${E2E_API_URL}/api/media/upload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent(fileName),
      'x-file-size': String(bytes.length)
    },
    body: bytes
  });
  if (!resp.ok) throw new Error(`Fixture upload failed: ${resp.status} ${await resp.text()}`);
  return resp.json();
}

async function classifyStream(mediaId: string, streamId: string, patch: Record<string, unknown>) {
  const resp = await fetch(`${E2E_API_URL}/api/media/${encodeURIComponent(mediaId)}/streams/${encodeURIComponent(streamId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch)
  });
  if (!resp.ok) throw new Error(`Stream classify failed: ${resp.status} ${await resp.text()}`);
}

async function navTo(page: Page, label: string) {
  await page.locator('aside.sidebar nav').getByRole('button', { name: new RegExp(label, 'i') }).click();
}

test.describe.serial('FramePilot Critical E2E User Journeys (isolated workspace)', () => {
  test('A-G: Projects, Sync, EDL approval gates, Captions, MP4 render, QA approval, and Audit chain', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    // A. Startup & Projects isolation check
    await page.goto('/');
    await expect(page.getByText('FramePilot', { exact: true })).toBeVisible();
    await expect(page.getByText('Prod Ready Trial')).toHaveCount(0);

    // Go to Projects view and create two isolated test projects
    await page.getByTitle('Switch or create a project').click();
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();

    await page.getByLabel('Project name').fill('E2E Alpha Project');
    await page.getByRole('button', { name: 'Create & open' }).click();
    await expect(page.getByTitle('Switch or create a project')).toContainText('E2E Alpha Project');

    await page.getByTitle('Switch or create a project').click();
    await page.getByLabel('Project name').fill('E2E Beta Project');
    await page.getByRole('button', { name: 'Create & open' }).click();
    await expect(page.getByTitle('Switch or create a project')).toContainText('E2E Beta Project');

    // Switch back to Alpha and confirm persistence across reload
    await page.getByTitle('Switch or create a project').click();
    const alphaCard = page.locator('.project-card', { hasText: 'E2E Alpha Project' });
    await alphaCard.getByRole('button', { name: 'Switch & open' }).click();
    await expect(page.getByTitle('Switch or create a project')).toContainText('E2E Alpha Project');

    await page.reload();
    await expect(page.getByTitle('Switch or create a project')).toContainText('E2E Alpha Project');

    // Verify backend active project is NOT production project
    const activeProj = await (await fetch(`${E2E_API_URL}/api/project`)).json();
    expect(activeProj.id).not.toBe(PROD_PROJECT_ID);
    expect(activeProj.name).toBe('E2E Alpha Project');

    // B. Upload synthetic AV fixture & verify Sync workflow via UI
    const avMedia = await uploadFixtureToActiveProject('synthetic-av.mp4');
    const vStream = avMedia.streams.find((s: any) => s.type === 'video');
    const aStream = avMedia.streams.find((s: any) => s.type === 'audio');
    await classifyStream(avMedia.id, vStream.id, { category: 'screen', priority: 'primary', enabled: true });
    await classifyStream(avMedia.id, aStream.id, { category: 'audio', priority: 'primary', enabled: true, syncReference: true });

    await page.reload();
    await navTo(page, 'Sync');
    await expect(page.getByRole('heading', { name: /synchronization/i })).toBeVisible();
    await expect(page.getByText('synthetic-av.mp4').first()).toBeVisible();

    await page.getByRole('button', { name: /Run synchronization|Run sync again/i }).click();
    await expect(page.getByText(/REFERENCE/i).first()).toBeVisible();

    // Persist across reload
    await page.reload();
    await navTo(page, 'Sync');
    await expect(page.getByText('synthetic-av.mp4').first()).toBeVisible();

    // C. EDL generation, approval gate, invalidation, and explicit approval
    await navTo(page, 'EDL Plan');
    await page.getByRole('button', { name: 'Generate EDL', exact: true }).click();
    await expect(page.getByText(/PENDING · v1/i)).toBeVisible();

    // Unapproved EDL cannot execute in Deliverables
    await navTo(page, 'Deliverables');
    await expect(page.getByRole('button', { name: 'Render approved EDL' })).toBeDisabled();

    // Explicitly approve EDL v1 via UI
    await navTo(page, 'EDL Plan');
    await page.getByRole('button', { name: 'Approve EDL' }).click();
    await expect(page.getByText(/APPROVED · v1/i)).toBeVisible();

    // D. Captions: add cue, edit text, verify preview, save (invalidates approval!), export SRT
    await expect(page.getByRole('heading', { name: /Captions & Subtitles/i })).toBeVisible();
    await page.getByRole('button', { name: 'Add cue' }).click();
    const cueInput = page.locator('.captions-cue-row textarea').first();
    await cueInput.fill('Playwright E2E burned-in caption check!');
    await expect(page.locator('.captions-preview-box')).toContainText('Playwright E2E burned-in caption check!');

    // Verify SRT download action triggers cleanly
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export SRT' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('.srt');

    // Save captions -> creates v2 and invalidates prior v1 approval
    await page.getByRole('button', { name: 'Save captions to EDL' }).click();
    await expect(page.getByText(/INVALIDATED · v2|PENDING · v2/i)).toBeVisible();

    // Explicitly approve EDL v2 before rendering
    await page.getByRole('button', { name: 'Approve EDL' }).click();
    await expect(page.getByText(/APPROVED · v2/i)).toBeVisible();

    // E. Deliverables: MP4 render locked for audiovisual EDL, execute & verify video stream
    await navTo(page, 'Deliverables');
    const formatSelect = page.locator('label', { hasText: /^Format/ }).locator('select');
    await expect(formatSelect).toBeDisabled();
    await expect(formatSelect).toHaveValue('mp4');

    const renderBtn = page.getByRole('button', { name: 'Render approved EDL' });
    await expect(renderBtn).toBeEnabled();
    await renderBtn.click();

    await expect(page.getByText('EXEC: COMPLETED').first()).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('video.output-preview').first()).toBeVisible();

    // Verify via backend FFprobe that deliverable is a real MP4 with video + audio
    const projAfterMp4 = await (await fetch(`${E2E_API_URL}/api/project`)).json();
    expect(projAfterMp4.deliverables.length).toBeGreaterThanOrEqual(1);
    const mp4Deliv = projAfterMp4.deliverables[0];
    expect(mp4Deliv.outputFormat).toBe('mp4');
    const mp4Probe = await runFfprobe(mp4Deliv.outputPath);
    expect(mp4Probe.streams.some((s: any) => s.codec_type === 'video')).toBe(true);
    expect(mp4Probe.streams.some((s: any) => s.codec_type === 'audio')).toBe(true);

    // F. QA run & explicit quality approval (must NOT auto-approve after render!)
    await expect(page.getByText('QUALITY APPROVED')).toHaveCount(0);
    await page.getByRole('button', { name: 'Run QA' }).first().click();
    await expect(page.getByText(/QA: (PASS|NEEDS_REVIEW|WARNING)/i).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('QUALITY APPROVED')).toHaveCount(0);

    // Explicitly approve quality through UI
    await page.getByRole('button', { name: 'Approve quality' }).first().click();
    await expect(page.getByText('QUALITY APPROVED').first()).toBeVisible();

    // G. Audit history & SHA-256 chain integrity
    await expect(page.getByRole('heading', { name: /Audit & approval history/i })).toBeVisible();
    await expect(page.getByText('CHAIN INTACT')).toBeVisible();
    await expect(page.getByText(/edl\.approval_accepted/i).first()).toBeVisible();
    await expect(page.getByText(/qa\.approval_accepted/i).first()).toBeVisible();

    // Verify blocked wrong-hash approval via API does not mutate state
    const badApproval = await fetch(`${E2E_API_URL}/api/edl/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', version: 2, edlHash: 'deadbeefdeadbeef' })
    });
    expect(badApproval.status).toBe(409);

    // Persistence across refresh
    await page.reload();
    await navTo(page, 'Deliverables');
    await expect(page.getByText('QUALITY APPROVED').first()).toBeVisible();
    await expect(page.getByText('CHAIN INTACT')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test('H: Audio-only project exports native WAV and M4A with zero video streams and audio-only QA', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.goto('/');
    await page.getByTitle('Switch or create a project').click();
    await page.getByLabel('Project name').fill('E2E Audio Only Project');
    await page.getByRole('button', { name: 'Create & open' }).click();
    await expect(page.getByTitle('Switch or create a project')).toContainText('E2E Audio Only Project');

    const audioMedia = await uploadFixtureToActiveProject('synthetic-audio.wav');
    const aStream = audioMedia.streams.find((s: any) => s.type === 'audio');
    await classifyStream(audioMedia.id, aStream.id, { category: 'audio', priority: 'primary', enabled: true, syncReference: true });

    await page.reload();
    await navTo(page, 'Sync');
    await page.getByRole('button', { name: /Run synchronization|Run sync again/i }).click();
    await expect(page.getByText(/REFERENCE/i).first()).toBeVisible();

    await navTo(page, 'EDL Plan');
    await page.getByRole('button', { name: 'Generate EDL', exact: true }).click();
    await expect(page.getByText(/PENDING · v1/i)).toBeVisible();
    await page.getByRole('button', { name: 'Approve EDL' }).click();
    await expect(page.getByText(/APPROVED · v1/i)).toBeVisible();

    await navTo(page, 'Deliverables');
    const formatSelect = page.locator('label', { hasText: /^Format/ }).locator('select');
    await expect(formatSelect).toBeEnabled();
    await formatSelect.selectOption('wav');
    await page.getByRole('button', { name: 'Render approved EDL' }).click();
    await expect(page.locator('audio.output-audio-preview').first()).toBeVisible({ timeout: 30_000 });

    // Run QA on WAV -> visual must be NOT_APPLICABLE
    await page.getByRole('button', { name: 'Run QA' }).first().click();
    await expect(page.getByText('VISUAL: NOT_APPLICABLE').first()).toBeVisible({ timeout: 25_000 });

    // Export M4A too
    await formatSelect.selectOption('m4a');
    await page.getByRole('button', { name: 'Render approved EDL' }).click();
    await expect(page.getByText(/\.m4a/i).first()).toBeVisible({ timeout: 30_000 });

    // Confirm BOTH audio-only outputs via FFprobe contain 0 video streams and exact MIME types
    const proj = await (await fetch(`${E2E_API_URL}/api/project`)).json();
    const wavDeliv = proj.deliverables.find((d: any) => d.outputFormat === 'wav');
    const m4aDeliv = proj.deliverables.find((d: any) => d.outputFormat === 'm4a');
    expect(wavDeliv).toBeTruthy();
    expect(m4aDeliv).toBeTruthy();

    const wavProbe = await runFfprobe(wavDeliv.outputPath);
    const m4aProbe = await runFfprobe(m4aDeliv.outputPath);
    expect(wavProbe.streams.filter((s: any) => s.codec_type === 'video').length).toBe(0);
    expect(m4aProbe.streams.filter((s: any) => s.codec_type === 'video').length).toBe(0);
    expect(wavProbe.streams.find((s: any) => s.codec_type === 'audio').codec_name).toBe('pcm_s16le');
    expect(m4aProbe.streams.find((s: any) => s.codec_type === 'audio').codec_name).toBe('aac');

    const wavHead = await fetch(`${E2E_API_URL}/api/deliverables/${wavDeliv.id}/video`, { method: 'HEAD' });
    const m4aHead = await fetch(`${E2E_API_URL}/api/deliverables/${m4aDeliv.id}/video`, { method: 'HEAD' });
    expect(wavHead.headers.get('content-type')).toBe('audio/wav');
    expect(m4aHead.headers.get('content-type')).toBe('audio/mp4');

    expect(pageErrors).toEqual([]);
  });
});
