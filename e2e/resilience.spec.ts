/**
 * Resilience path (docs/04 P5 exit gate: "demo survives 3G throttling and one forced
 * disconnect").
 *
 * Two halves, one room, because both are about the same promise: a slow or broken link
 * delays a message, it never loses or duplicates one.
 *
 * 1. Slow 3G on the reader's page: the message still arrives, translated.
 * 2. The sender's browser goes offline, sends while offline, then comes back: the bubble
 *    says it is waiting, the message flushes once, and the reader sees it exactly once.
 *
 * The fake provider answers `[target] text`, so "translated" is unambiguous.
 */

import { expect, test, type Browser, type Page } from '@playwright/test';

const ROOM_NAME = 'Resilience';
/** Slow 3G as Chrome DevTools defines it: 400 ms RTT, 400 kbit/s each way. */
const SLOW_3G = {
  offline: false,
  latency: 400,
  downloadThroughput: (400 * 1024) / 8,
  uploadThroughput: (400 * 1024) / 8,
  connectionType: 'cellular3g',
} as const;
const UNTHROTTLED = {
  offline: false,
  latency: 0,
  downloadThroughput: -1,
  uploadThroughput: -1,
} as const;

async function enterAsGuest(page: Page, name: string, language: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'SignBridge' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue as guest' }).click();
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('You read and write in').selectOption(language);
  await page.getByRole('button', { name: 'Continue as guest' }).click();
  await expect(page.locator('aside')).toBeVisible();
}

async function createRoom(page: Page, name: string, language: string): Promise<string> {
  await enterAsGuest(page, name, language);
  await page.getByRole('button', { name: 'Create a room' }).click();
  await page.getByLabel('Room name').fill(ROOM_NAME);
  await page.getByRole('button', { name: 'Create and join' }).click();
  await expect(page.getByRole('heading', { name: ROOM_NAME })).toBeVisible();

  // The room code lives in the Invite panel, not in the header.
  await page.locator('header details summary').first().click();
  await page.getByRole('button', { name: 'Invite' }).click();
  const code = page.locator('header').getByText(/^[A-Z0-9]{8}$/).first();
  await expect(code).toBeVisible();
  return (await code.innerText()).trim();
}

async function joinRoomWithCode(
  page: Page,
  name: string,
  language: string,
  code: string,
): Promise<void> {
  await enterAsGuest(page, name, language);
  // The workspace UI follows the guest's language, so target the pane by shape, not copy.
  await page.locator('main input').fill(code);
  await page.locator('main button[type="submit"]').click();
  await expect(page.getByRole('heading', { name: ROOM_NAME })).toBeVisible();
}

async function send(page: Page, composerLabel: string, text: string): Promise<void> {
  const composer = page.getByRole('textbox', { name: composerLabel });
  await composer.fill(text);
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
}

test('a slow link still delivers, and an offline send flushes exactly once', async ({ browser }) => {
  const aliceContext = await browser.newContext({ locale: 'en-US' });
  const bobContext = await browser.newContext({ locale: 'en-US' });
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();

  const code = await createRoom(alice, 'Mira', 'en');
  await joinRoomWithCode(bob, 'Kenji', 'ja', code);

  // --- 1. Slow 3G on the reader's page ------------------------------------------------
  const cdp = await bobContext.newCDPSession(bob);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', SLOW_3G);

  await send(alice, 'Message in English', 'Slow link');
  // Generous: 400 ms RTT plus a 400 kbit/s pipe, and the assertion is delivery, not speed.
  await expect(bob.getByText('[ja] Slow link')).toBeVisible({ timeout: 20_000 });

  await cdp.send('Network.emulateNetworkConditions', UNTHROTTLED);
  await cdp.detach();

  // --- 2. The sender goes offline, sends, then comes back -----------------------------
  await bobContext.setOffline(true);
  // The banner is the app's own signal that the socket is gone, so the next send takes the
  // queue path. Playwright's offline emulation leaves `navigator.onLine` true, so the app
  // says "Reconnecting…" here instead of the offline copy; the queue is the same either way.
  await expect(bob.getByRole('status').filter({ hasText: '…' })).toBeVisible({ timeout: 15_000 });

  await send(bob, '日本語でメッセージ', 'Queued while offline');
  const queuedBubble = bob.locator('li', { hasText: 'Queued while offline' });
  // Bob's interface is Japanese, so the waiting label is the ja catalog's copy.
  await expect(queuedBubble.getByText('オンラインになったら送信します。')).toBeVisible();

  await bobContext.setOffline(false);
  // Reconnect, rejoin with `sinceSeq`, then flush the queue in order (FR-34).
  await expect(alice.getByText('[en] Queued while offline')).toBeVisible({ timeout: 25_000 });
  // Exactly once: the same `clientId` makes a retry a duplicate, never a second row.
  await expect(alice.locator('li', { hasText: 'Queued while offline' })).toHaveCount(1);
  await expect(queuedBubble.getByText('オンラインになったら送信します。')).toHaveCount(0);

  await aliceContext.close();
  await bobContext.close();
});
